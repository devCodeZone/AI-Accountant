import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { sb } from "@/lib/supabase";
import { audit, bestMatch } from "@/lib/db";
import type { Mode } from "@/lib/types";

/**
 * Receives money entries sent by the IH Ledger app ("Add to accounts" button).
 * Protected by a shared secret (env LEDGER_IMPORT_KEY) — NOT by the login cookie.
 * Safe to send twice: every entry carries a stable id, saved in `reference`, and repeats are skipped.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_PROJECT = /^(general\s*\/\s*office|general|office|none|-)?$/i;

function keyOk(req: Request) {
  const want = process.env.LEDGER_IMPORT_KEY || "";
  if (want.length < 16) return false;
  const h = req.headers.get("authorization") || "";
  const got = (h.startsWith("Bearer ") ? h.slice(7) : req.headers.get("x-api-key") || "").trim();
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

function modeOf(s: string): Mode {
  const m = (s || "").toLowerCase();
  if (/upi|gpay|phonepe|paytm/.test(m)) return "upi";
  if (/cheque|chq/.test(m)) return "cheque";
  if (/card/.test(m)) return "card";
  if (/bank|neft|rtgs|imps|online|transfer/.test(m)) return "bank";
  return "cash";
}

export async function POST(req: Request) {
  if (!process.env.LEDGER_IMPORT_KEY || process.env.LEDGER_IMPORT_KEY.length < 16)
    return NextResponse.json({ error: "LEDGER_IMPORT_KEY is not set on the Accounts app" }, { status: 503 });
  if (!keyOk(req)) return NextResponse.json({ error: "Wrong key" }, { status: 401 });

  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Bad JSON" }, { status: 400 }); }
  if (body?.source !== "inviting-homes-ledger" || !Array.isArray(body.entries) || !body.entries.length)
    return NextResponse.json({ error: "Nothing to import" }, { status: 400 });
  if (body.entries.length > 1000) return NextResponse.json({ error: "Max 1000 entries per batch" }, { status: 400 });

  const db = sb();

  // Company: match on its external id; if there is only one company, use it.
  let company: any = null;
  const ext = String(body.company || "");
  if (ext) {
    const { data } = await db.from("companies").select("id,name").eq("sso_external_id", ext).limit(1);
    company = data?.[0] ?? null;
  }
  if (!company) {
    const { data } = await db.from("companies").select("id,name").eq("is_demo", false).limit(2);
    if (data?.length === 1) company = data[0];
  }
  if (!company) return NextResponse.json({ error: `Unknown company "${ext}"` }, { status: 404 });
  const cid = company.id as string;

  // Validate the WHOLE batch first — nothing is saved if any row is bad.
  const clean: any[] = [];
  for (const [i, e] of body.entries.entries()) {
    const amount = Math.round(Number(e.amount) * 100) / 100;
    if (!e.externalId || !/^[\w-]{3,80}$/.test(String(e.externalId))) return NextResponse.json({ error: `Row ${i + 1}: bad id` }, { status: 400 });
    if (!(amount > 0)) return NextResponse.json({ error: `Row ${i + 1}: bad amount` }, { status: 400 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.date))) return NextResponse.json({ error: `Row ${i + 1}: bad date` }, { status: 400 });
    if (e.direction !== "IN" && e.direction !== "OUT") return NextResponse.json({ error: `Row ${i + 1}: bad direction` }, { status: 400 });
    clean.push({ ...e, amount });
  }

  // Skip entries already imported earlier
  const ids = clean.map((e) => String(e.externalId));
  const { data: have } = await db.from("transactions").select("reference").eq("company_id", cid).in("reference", ids).is("deleted_at", null);
  const done = new Set((have ?? []).map((r: any) => r.reference));
  const fresh = clean.filter((e) => !done.has(String(e.externalId)));
  if (!fresh.length) return NextResponse.json({ ok: true, imported: 0, skipped: clean.length, note: "Already in Accounts" });

  const [{ data: accs }, { data: projs }, { data: pts }] = await Promise.all([
    db.from("accounts").select("id,type,is_default").eq("company_id", cid).eq("active", true),
    db.from("projects").select("id,name").eq("company_id", cid).is("deleted_at", null),
    db.from("parties").select("id,name,type").eq("company_id", cid).is("deleted_at", null),
  ]);
  const parties: any[] = [...(pts ?? [])];
  const accounts = accs ?? [], projects: any[] = [...(projs ?? [])];
  const pick = (mode: Mode) => {
    const pool = accounts.filter((a: any) => (mode === "cash" ? a.type === "cash" : a.type !== "cash"));
    return (pool.find((a: any) => a.is_default) ?? pool[0] ?? accounts[0])?.id ?? null;
  };

  // Projects: reuse by name, create when new ("General / Office" = no project)
  const createdProjects: string[] = [];
  const projectId = async (name: string) => {
    const nm = (name || "").trim();
    if (NO_PROJECT.test(nm)) return null;
    const exact = projects.find((p) => p.name.trim().toLowerCase() === nm.toLowerCase());
    const hit = exact ?? bestMatch(nm, projects, (p: any) => p.name, 0.9);
    if (hit) return (hit as any).id as string;
    const { data, error } = await db.from("projects").insert({ company_id: cid, name: nm, status: "active" }).select("id,name").single();
    if (error) throw error;
    projects.push(data); createdProjects.push(nm);
    return data.id as string;
  };

  // People: reuse by name, create when new (worker -> labour, vendor -> vendor, client -> client)
  const typeOf = (t: string) => (t === "WORKER" ? "labour" : t === "CLIENT" ? "client" : "vendor");
  const partyId = async (name: string, kind: string, extra: any = {}) => {
    const nm = (name || "").trim();
    if (!nm) return null;
    const exact = parties.find((p) => p.name.trim().toLowerCase() === nm.toLowerCase());
    if (exact) return exact.id as string;
    const { data, error } = await db.from("parties").insert({
      company_id: cid, name: nm, type: typeOf(kind), trade: extra.trade || null, phone: extra.phone || null, address: extra.address || null,
    }).select("id,name,type").single();
    if (error) throw error;
    parties.push(data);
    return data.id as string;
  };

  try {
    if (Array.isArray(body.parties)) {
      for (const p of body.parties.slice(0, 2000)) if (p?.name && ["WORKER", "VENDOR", "CLIENT"].includes(p.type)) await partyId(String(p.name), p.type, p);
    }
    const rows: any[] = [];
    for (const e of fresh) {
      const mode = modeOf(e.paymentMode);
      const who = [e.personId, e.personName].filter(Boolean).join(" ") + (e.designation ? ` (${e.designation})` : "");
      rows.push({
        company_id: cid, txn_date: e.date, amount: e.amount, direction: e.direction === "IN" ? "in" : "out",
        entry_type: "money", mode, account_id: pick(mode), project_id: await projectId(e.project),
        party_id: e.partyKind === "WORKER" || e.partyKind === "VENDOR" || e.partyKind === "CLIENT" ? await partyId(String(e.partyName || ""), e.partyKind) : null,
        reference: String(e.externalId), notes: ["IH Ledger", who, e.note].filter(Boolean).join(" · ").slice(0, 500),
        source: "manual", status: "confirmed", is_approximate: false,
      });
    }
    const { data, error } = await db.from("transactions").insert(rows).select("id");
    if (error) throw error;
    await audit(cid, null, "import", null, "import", null, { from: "inviting-homes-ledger", batch: body.batch ?? null, count: data?.length ?? 0 });
    return NextResponse.json({ ok: true, imported: data?.length ?? 0, skipped: clean.length - fresh.length, newProjects: createdProjects });
  } catch (err: any) {
    const msg = String(err?.message || err);
    return NextResponse.json({ error: /PERIOD_LOCKED/.test(msg) ? "Some dates fall in a locked period in Accounts" : msg.slice(0, 200) }, { status: /PERIOD_LOCKED/.test(msg) ? 409 : 500 });
  }
}

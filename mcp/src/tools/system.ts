// System tools: status, download_models, job_status, cancel_job.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ffmpegOk, probe } from "../audio";
import { findChrome } from "../chrome";
import { download, plan } from "../download";
import { gpuExecutionProvider } from "../engines";
import { BUNDLED } from "../fonts";
import * as jobs from "../jobs";
import { installed, isReady, UNIT_IDS, UNITS } from "../models";
import * as store from "../transcript";
import { VOICE_INFO, type VoiceModel } from "../voices";
import { Background, fail, heavy, text, type Extra } from "./common";

export function registerSystemTools(server: McpServer) {
  server.registerTool(
    "status",
    {
      title: "Durum",
      description: "Hangi modellerin diskte olduğunu, indirilebilecek eksik modelleri (boyutlarıyla), ffmpeg'in kurulu olup olmadığını ve kayıtlı transkriptleri gösterir.",
      inputSchema: {},
    },
    async () => {
      const [ff, fp] = await Promise.all([
        ffmpegOk(),
        probe("/dev/null").then(() => true, (e: Error) => !/çalıştırılamadı/.test(e.message)),
      ]);
      const m = installed();
      return text(
        JSON.stringify({
          ffmpeg: ff && fp,
          ffprobe: fp,
          chrome: findChrome(),
          gpu: gpuExecutionProvider(),
          ...m,
          voices: Object.fromEntries((Object.keys(VOICE_INFO) as VoiceModel[]).map((v) => [v, { ...VOICE_INFO[v], installed: isReady(`voice-${v}`) }])),
          fonts: BUNDLED.map((f) => f.family),
          transcripts: store.list().length,
        }),
      );
    },
  );

  server.registerTool(
    "download_models",
    {
      title: "Modelleri indir",
      description:
        "Eksik modelleri model sunucusundan bu bilgisayara indirir (status eksik olanları boyutlarıyla listeler). İndirme yüzlerce MB olabilir; " +
        "KULLANICI KABUL ETMEDEN indirme. İstemci kullanıcıya soru sorabiliyorsa araç onayı kendisi sorar; sormuyorsa önce kullanıcıya sor, kabul ederse onay: true ile çağır. " +
        "onay verilmeden çağrılırsa yalnızca ne indirileceğini ve boyutunu söyler.",
      inputSchema: {
        models: z.array(z.enum(UNIT_IDS)).min(1).describe("İndirilecek modeller: " + Object.values(UNITS).map((u) => `${u.id} (${u.name}, ~${u.mb} MB)`).join("; ")),
        onay: z.boolean().optional().describe("Kullanıcı bu indirmeyi açıkça kabul ettiyse true"),
        background: Background,
      },
    },
    async (a, extra) => {
      try {
        const p = await plan(a.models);
        if (!p.units.length) return text("İstenen modellerin hepsi zaten kurulu.");
        const mb = Math.ceil(p.bytes / 1e6);
        const list = p.units.map((u) => `- ${u.name} (~${u.mb} MB)`).join("\n");
        const summaryText = `${list}\nToplam yaklaşık ${mb} MB, şuraya indirilir: ${p.root}`;
        let agreed = false;
        if (server.server.getClientCapabilities()?.elicitation) {
          // The client asks the user itself, so the answer does not pass through the model.
          try {
            const r = await server.server.elicitInput({
              message: `Şu modeller indirilsin mi?\n${summaryText}`,
              requestedSchema: { type: "object", properties: { onay: { type: "boolean", title: "İndir", description: `${mb} MB indirilecek` } }, required: ["onay"] },
            });
            if (r.action !== "accept" || r.content?.onay !== true) return text("Kullanıcı indirmeyi kabul etmedi; hiçbir şey indirilmedi.");
            agreed = true;
          } catch {
            // The client could not show the question; fall back to asking through the conversation.
          }
        }
        if (!agreed && a.onay !== true) {
          return text(`İndirme için kullanıcının onayı gerekiyor:\n${summaryText}\nKullanıcıya sor; kabul ederse bu aracı aynı modellerle onay: true vererek yeniden çağır. Hiçbir şey indirilmedi.`);
        }
        return await heavy("download_models", extra as unknown as Extra, a.background, async (report) => {
          await download(p, report);
          return `İndirildi:\n${list}`;
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "job_status",
    {
      title: "İş durumu",
      description:
        "Arka planda başlatılan bir işin durumunu ve bittiyse sonucunu verir. job_id verilmezse bütün işleri listeler. " +
        "wait verilirse iş bitene kadar en fazla o kadar saniye (0–60) bekleyip sonucu döner.",
      inputSchema: {
        job_id: z.string().optional(),
        wait: z.number().min(0).max(60).optional().describe("İş bitene kadar en fazla bu kadar saniye bekle (0–60 sn)"),
      },
    },
    async (a) => {
      if (!a.job_id) {
        const all = jobs.list();
        return text(all.length ? all.map(jobs.describe).join("\n") : "Kayıtlı iş yok.");
      }
      const j = a.wait ? await jobs.waitFor(a.job_id, a.wait) : jobs.get(a.job_id);
      return j ? text(jobs.describe(j)) : fail(`"${a.job_id}" kimlikli iş yok (sunucu yeniden başlamış olabilir).`);
    },
  );

  server.registerTool(
    "cancel_job",
    {
      title: "İşi durdur",
      description: "Çalışan ya da sırada bekleyen bir arka plan işini (transcribe, dub, render_captions vb.) ve varsa Chrome / ffmpeg sürecini durdurur. job_id verilmezse o an çalışan (yoksa sıradaki son) işi durdurur.",
      inputSchema: { job_id: z.string().optional().describe("Durdurulacak işin kimliği (j1, j2...); verilmezse çalışan iş") },
    },
    async (a) => {
      try {
        const j = jobs.cancel(a.job_id);
        return text(jobs.describe(j));
      } catch (e) {
        return fail(e);
      }
    },
  );
}

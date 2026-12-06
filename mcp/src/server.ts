// Harfiyen as an MCP server over stdio. Audio and video stay on this computer, as in the web app.

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { killActiveProcesses } from "./audio";
import { killActiveBrowsers } from "./chrome";
import * as jobs from "./jobs";
import { releaseAllModels } from "./modelCache";
import { registerAlignmentTools } from "./tools/alignment";
import { registerDubTools } from "./tools/dub";
import { registerEditingTools } from "./tools/editing";
import { registerRenderTools } from "./tools/render";
import { registerSpeakerTools } from "./tools/speakers";
import { registerSystemTools } from "./tools/system";
import { registerTranscriptTools } from "./tools/transcripts";

// stdout carries the protocol: anything printed there would corrupt it.
console.log = console.error;

// onnxruntime turns float16 data into a Float16Array where the runtime has one (Node 26), and onnxruntime-node's
// binding cannot read that yet. Without it float16 stays a Uint16Array, as on older Node. Before any tensor is made.
delete (globalThis as { Float16Array?: unknown }).Float16Array;

// The package's own version: package.json sits one level up from both src/server.ts and dist/server.js.
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

/** Sent once at the start: the usual order of the tools, so the model does not find it out by trial. */
const INSTRUCTIONS = [
  "Harfiyen: konuşmayı yazıya döker, düzenler, çevirir, seslendirir ve altyazılı video yazar.",
  "Akış: status (eksik model varsa download_models, kullanıcı onayıyla) → transcribe / import_subtitles / import_project → transkript kimliğiyle çalış.",
  "Okuma: get_transcript lines en ucuzudur; [ilk..son] kelime sıraları edit_words, cut_words, bleep_words, retime_words ve set_range'e verilir. Bir şey aramak için find_text, tüm metni çekmekten ucuzdur.",
  "Kurgu: plan_jump_cut ya da cut_words, gerekirse set_range; seslendirme: translate → dub.",
  "Video: render_captions önce preview_at ile tek kare (saniyeler sürer), beğenilince tam video. Uzun işlerde background=true ve job_status.",
  "Her düzenleme undo ile geri alınır; history son düzenlemeleri listeler.",
].join("\n");

const server = new McpServer({ name: "harfiyen", version }, { instructions: INSTRUCTIONS });

registerSystemTools(server);
registerTranscriptTools(server);
registerEditingTools(server);
registerAlignmentTools(server);
registerSpeakerTools(server);
registerRenderTools(server);
registerDubTools(server);

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  jobs.cancelAll();
  killActiveBrowsers();
  killActiveProcesses();
  const forceExit = setTimeout(() => process.exit(code), 2_000);
  forceExit.unref();
  void releaseAllModels().finally(() => process.exit(code));
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.stdin.on("close", () => shutdown(0));
process.stdin.on("end", () => shutdown(0));

await server.connect(new StdioServerTransport());

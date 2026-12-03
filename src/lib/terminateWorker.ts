/**
 * Gracefully unloads a worker's ONNX sessions and WebGPU device before
 * terminating the worker thread, so GPU-process buffers are freed
 * deterministically and WASM linear memory is reclaimed immediately.
 */
export function unloadAndTerminate(worker: Worker, timeoutMs = 1500): void {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    worker.removeEventListener("message", onMessage);
    worker.removeEventListener("error", finish);
    worker.terminate();
  };
  const onMessage = (ev: MessageEvent<{ type?: string }>) => {
    if (ev.data?.type === "unloaded") finish();
  };
  const timer = setTimeout(finish, timeoutMs);
  worker.addEventListener("message", onMessage);
  worker.addEventListener("error", finish);
  try {
    worker.postMessage({ type: "unload" });
  } catch {
    finish();
  }
}

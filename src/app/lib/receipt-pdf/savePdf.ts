/**
 * Hand a finished PDF to the user (plan §7.4). Call it synchronously from the tap handler with
 * bytes that are already prepared (`usePreparedPdf`): iOS rejects `navigator.share` when too much
 * async work sits between the tap and the call, so nothing is awaited before the share call.
 * Never `window.open(blobUrl)`: in an iOS standalone PWA that has no way back.
 */
export async function savePdf(
  bytes: Uint8Array,
  filename: string,
): Promise<"shared" | "downloaded" | "cancelled"> {
  const file = new File([bytes as BlobPart], filename, { type: "application/pdf" });
  const touchPrimary = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

  if (touchPrimary && "canShare" in navigator && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename.replace(/\.pdf$/, "") });
      return "shared";
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return "cancelled";
      throw err;
    }
  }

  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 30_000);
  return "downloaded";
}

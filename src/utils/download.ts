/**
 * The one survivor of the old `fileUtils.ts` (see 05-implementation-plan.md
 * §2.3): trigger a browser download of a Blob under a given name.
 * No wire knowledge lives here.
 */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  // Revoke on a delay so the browser has time to start the download.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

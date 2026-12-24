// Dev-only preview helper. Pictures load through smfile://, which only Electron serves; a preview
// fixture's data: URL arrives wrapped as smfile://local/data… and must be unwrapped for plain Chromium.
const SMFILE_ROOT = 'smfile://local/'
const SMFILE_DATA = `${SMFILE_ROOT}data`

/** The data: URL inside a `smfile://local/data…` value; any other value unchanged. */
export function unwrapSmfile(value: string): string {
  return value.startsWith(SMFILE_DATA) ? decodeURIComponent(value.slice(SMFILE_ROOT.length)) : value
}

/** Unwrap on both routes React uses for an image: `setAttribute('src')` and the `src` property. */
export function installSmfileUnwrap(): void {
  const setAttribute = Element.prototype.setAttribute
  Element.prototype.setAttribute = function (name: string, value: string) {
    setAttribute.call(this, name, name === 'src' ? unwrapSmfile(String(value)) : value)
  }

  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')
  const setSrc = src?.set
  if (!src || !setSrc) throw new Error('HTMLImageElement.prototype.src has no setter to patch')
  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    ...src,
    set(this: HTMLImageElement, value: string) {
      setSrc.call(this, unwrapSmfile(String(value)))
    },
  })
}

/**
 * Plain sentences for desktop-control refusal codes. The ONE source is
 * src/main/lib/desktop/desktopRefusals.json (also required by desktopContract.cjs);
 * this is a Vite JSON import of data, not of main-process code.
 */
import raw from '../../main/lib/desktop/desktopRefusals.json'

const MAP = raw as Record<string, string>

/** Plain sentence for a desktop reason code; never returns the raw code. */
export function refusalText(code: string | null | undefined): string {
  return code && code !== '_unknown' && Object.prototype.hasOwnProperty.call(MAP, code) ? MAP[code] : MAP._unknown
}

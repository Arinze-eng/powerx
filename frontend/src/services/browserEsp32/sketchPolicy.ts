/** Narrow input policy, not a C++ parser or an execution sandbox. */
export const MAX_SKETCH_BYTES = 64 * 1024;
export function validSketchSource(source: unknown): source is string {
  if (
    typeof source !== 'string' ||
    !source.length ||
    source.length > MAX_SKETCH_BYTES ||
    new TextEncoder().encode(source).length > MAX_SKETCH_BYTES ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(source) ||
    source.includes('%:') ||
    /\?\?[=/'()!<>-]/.test(source) ||
    /\\[\r\n]/.test(source)
  )
    return false;
  // Deliberately restrictive: no directive can select another header or compiler option.
  // Even # in comments/strings is rejected unless it forms one of these whole lines.
  return source
    .split(/\r\n|\r|\n/)
    .every(
      (line) =>
        !line.includes('#') ||
        /^[ \t]*#[ \t]*(?:include[ \t]*<Arduino\.h>[ \t]*|define[ \t]+[A-Za-z_]\w*(?:\([^#]*\))?(?:[ \t]+[^#]*)?|undef[ \t]+[A-Za-z_]\w*[ \t]*)$/.test(
          line,
        ),
    );
}

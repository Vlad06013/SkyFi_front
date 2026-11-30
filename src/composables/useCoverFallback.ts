import { reactive } from 'vue';

/** Ссылка обложки, которая не загрузилась: вместо битой картинки — название. */
export function useCoverFallback() {
  const brokenCovers = reactive(new Set<string>());

  function markCoverBroken(src: string) {
    if (src) brokenCovers.add(src);
  }

  function coverShown(src: string) {
    return src !== '' && !brokenCovers.has(src);
  }

  return { markCoverBroken, coverShown };
}

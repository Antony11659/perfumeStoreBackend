const words = value => (value ?? "").normalize("NFKC").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const contains = (text, phrase) => phrase && (" " + text + " ").includes(" " + phrase + " ");
const generic = /^(?:(?:духи|парфюм|парфюмерная вода|унисекс|perfume|unisex|eau de parfum) )*$/u;

// Only discard generic words outside the catalog name.
function surroundedByGeneric(input, name) {
  const padded = " " + input + " ";
  const index = padded.indexOf(" " + name + " ");
  if (index < 0) return false;
  return generic.test(padded.slice(1, index + 1)) && generic.test(padded.slice(index + name.length + 2));
}

function identity(perfume) {
  return { perfumeId: perfume?.id ?? null, perfumeName: perfume?.name ?? null,
    brandId: perfume?.brand?.id ?? null, brandName: perfume?.brand?.name ?? null };
}

export function createSkuMatcher(perfumes) {
  const catalog = perfumes.filter(p => !p.is_archived && p.is_active !== false)
    .map(perfume => ({ perfume, name: words(perfume.name), label: words(perfume.brand?.name) }));

  return ({ name, offerId, attributes }) => {
    const evidence = [];
    const warnings = [];
    const amounts = new Set();
    function extract(value, source) {
      const raw = String(value ?? "").normalize("NFKC").trim();
      const input = source === "attribute" && /^\d+(?:[.,]\d+)?$/.test(raw) ? raw + "ml" : raw;
      return input.replace(/(?<!\d)(?<!\d[.,])(\d+(?:[.,]\d+)?)\s*(?:мл|ml)(?![\p{L}\d])/giu, (_, digits) => {
        const amount = digits.replace(",", ".").replace(/^0+(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
        amounts.add(amount);
        evidence.push(source + ": " + amount + " ml");
        return " ";
      }).trim().replace(/\s+/gu, " ");
    }
    const extractedPerfumeName = extract(offerId, "offerId") || null;
    const offer = words(extractedPerfumeName);
    const title = words(extract(name, "title"));
    for (const value of attributes?.volumesMl ?? []) extract(value, "attribute");
    const [amount] = amounts;
    const extractedVolume = amounts.size === 1 && Number(amount) > 0 && String(Number(amount)) === amount
      ? Number(amount) : null;
    if (amounts.size > 1) warnings.push("volume_conflict");
    else if (!extractedVolume) warnings.push(amounts.size ? "invalid_volume" : "volume_missing");

    // A nonempty Offer ID is a complete perfume name, even when it contains a brand word.
    const candidates = [];
    for (const { perfume, name, label } of catalog) {
      if (!name) continue;
      const titleMatch = surroundedByGeneric(title, name) ||
        (label && surroundedByGeneric(title, label + " " + name));
      let score = 0;
      if (extractedPerfumeName === perfume.name) score = 5;
      else if (offer === name) score = 4;
      else if (titleMatch) score = 3;
      else if (contains(offer, name) || contains(name, offer)) score = 2;
      else if (contains(title, name)) score = 1;
      if (score) candidates.push({ perfume, score, titleMatch });
    }
    candidates.sort((a, b) => b.score - a.score || b.perfume.name.length - a.perfume.name.length);
    const top = candidates[0];
    const complete = top && top.score >= (extractedPerfumeName ? 4 : 3);
    const ambiguous = complete && candidates[1]?.score === top.score;
    const perfume = complete && !ambiguous ? top.perfume : null;
    if (ambiguous) warnings.push("ambiguous_perfume");
    else if (!perfume) warnings.push("perfume_not_found");
    if (perfume) {
      evidence.push(top.score === 5 ? "offerId: exact name" : top.score === 4 ? "offerId: normalized name" : "title: catalog match");
      if (extractedPerfumeName && top.titleMatch) evidence.push("title: confirms perfume");
      else if (extractedPerfumeName && candidates.some(c => c.titleMatch)) warnings.push("perfume_conflict");
    }
    if (!perfume?.brand) warnings.push("brand_unresolved");
    const variant = perfume?.variants?.find(v => extractedVolume !== null && v.volume_ml === extractedVolume);
    if (perfume && extractedVolume && !variant) warnings.push("variant_not_registered");
    if (variant) evidence.push("Registered volume: " + extractedVolume + " ml");
    return {
      ...identity(perfume), extractedPerfumeName, extractedVolume, volumeMl: variant?.volume_ml ?? null,
      registeredVariant: variant ? { id: variant.id, volumeMl: variant.volume_ml } : null,
      alternatives: candidates.filter(c => c.perfume !== perfume).slice(0, 5).map(c => identity(c.perfume)),
      confidence: perfume ? (top.score === 5 && variant && !warnings.length ? "exact" : "possible") : candidates.length ? "partial" : "none",
      warnings, evidence,
    };
  };
}

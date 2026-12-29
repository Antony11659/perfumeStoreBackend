export const motiveV1 = {
  shopCode: "motive", version: 1, categoryId: 17028988, typeId: 93397,
  currency: "RUB", dimensionUnit: "mm", weightUnit: "g",
  shelfLifeDays: 1800, customs: { code: "3303001000", name: "Духи", dictionaryId: 971397736 },
  marking: true, vat: "No VAT", barcodePolicy: "Automatic Ozon assignment",
  genders: {
    U: { label: "унисекс", name: "Унисекс Стойкие", dictionaryId: 972992415 },
    M: { label: "мужские", name: "Мужские Стойкие", dictionaryId: 972992416 },
    W: { label: "женские", name: "Женские Стойкие", dictionaryId: 972992417 },
  },
  volumes: {
    1:  { price: 20,   width: 50, height: 80,  depth: 30, weight: 10 },
    3:  { price: 6888, width: 50, height: 80,  depth: 30, weight: 10 },
    5:  { price: 6888, width: 50, height: 80,  depth: 30, weight: 10 },
    10: { price: 6888, width: 50, height: 100, depth: 30, weight: 15 },
    20: { price: 6888, width: 50, height: 80,  depth: 40, weight: 30 },
    30: { price: 6888, width: 50, height: 80,  depth: 40, weight: 45 },
    50: { price: 6888, width: 50, height: 100, depth: 40, weight: 65 },
  },
};

// Motive's single 1 ml sample is the only exempt format in this template.
export const sampleExempt = volume => volume === 1;

// The ERP key and offer suffix always use the internal volume.
const marketplaceMl = Object.freeze({
  1: "1.1", 3: "3.1", 5: "5.1", 10: "10.1", 20: "20.1", 30: "30.1", 50: "50.1",
});

export function marketplaceVolumeMl(internalMl) {
  return Number.isInteger(internalMl) && Object.hasOwn(motiveV1.volumes, internalMl)
    ? marketplaceMl[internalMl] ?? null : null;
}

// GTIN matching accepts only a nominal volume or its configured marketplace value.
// The broader catalog suggestion ranges are not evidence of product identity.
export function registeredVolumeMl(raw) {
  if (!["string", "number"].includes(typeof raw) || !/^\d+(?:[.,]\d+)?$/.test(String(raw).trim())) return null;
  const value = Number(String(raw).replace(",", "."));
  for (const [internal, declared] of Object.entries(marketplaceMl)) {
    if (value === Number(internal) || value === Number(declared)) return Number(internal);
  }
  return null;
}

export function motiveTitle(name, label, volume) {
  return `Духи ${name}, ${label}, ${marketplaceVolumeMl(volume)} мл`;
}

export function validMotiveVolume(item, volume) {
  const declared = marketplaceVolumeMl(volume);
  const suffix = " " + volume + "ml";
  if (!declared || !item?.offer_id?.endsWith(suffix) || !Array.isArray(item.attributes)) return false;
  const name = item.offer_id.slice(0, -suffix.length);
  const quantities = item.attributes.filter(a => a.id === 8163);
  return !!name && Object.values(motiveV1.genders).some(g => item.name === motiveTitle(name, g.label, volume)) &&
    quantities.length === 1 && quantities[0].values?.length === 1 && quantities[0].values[0]?.value === declared;
}

// The same checks apply to model output, manual entries and draft identity fields.
const aliases = [
  "монталь", "монтале", "монтал", "montall", "montal", "луи виттон", "луи вюиттон", "луи витон",
  "louis vuitton", "luis vuitton", "lv", "парфюмс де марли", "де марли", "de marly", "pdm",
  "тициана теренци", "тизиана терензи", "том форд", "шанель", "диор", "байредо", "кильян",
  "киллиан", "kilian", "мансера", "мемо париж", "ив сен лоран", "ysl", "гермес", "армани",
  "мон таль", "монтэль", "монтейл", "монталэ", "монталле", "тициана теренси", "парфам де марли",
  "бай килиан", "байреду", "булгари", "бёрберри", "берберри", "каролина эррера", "хьюго босс",
  "хермес", "гермэс", "жон поль готье", "жан поль готье", "дольче габбана", "пако рабан", "ланвин",
  "версаче", "гуччи", "крид", "аззаро", "ланком", "армаф", "живанши", "жо малон",
];
const letters = { а:"a", б:"b", в:"v", г:"g", д:"d", е:"e", ё:"e", ж:"zh", з:"z", и:"i", й:"i", к:"k",
  л:"l", м:"m", н:"n", о:"o", п:"p", р:"r", с:"s", т:"t", у:"u", ф:"f", х:"h", ц:"ts", ч:"ch",
  ш:"sh", щ:"shch", ъ:"", ы:"y", ь:"", э:"e", ю:"yu", я:"ya" };
const clean = s => s.normalize("NFKD").toLowerCase().replace(/[\p{M}\p{Cf}]/gu, "");
const fold = s => clean(s).replace(/[а-яё]/g, c => letters[c]).replace(/[^\p{L}\p{N}]/gu, "");
const lookalikes = { а:"a", е:"e", о:"o", с:"c", р:"p", х:"x", у:"y", т:"t", м:"m", н:"h", в:"b", к:"k" };

export function hasDesigner(text, brands) {
  const value = clean(text);
  const tokens = value.split(/[^\p{L}\p{N}]+/u).map(fold);
  const forms = [fold(value), fold(value.replace(/[аеосрхутмнвк]/g, c => lookalikes[c]))];
  return [...aliases, ...brands].filter(Boolean).some(brand => {
    const key = fold(brand);
    return key.length <= 3 ? key.length > 0 && tokens.includes(key) : forms.some(s => s.includes(key));
  });
}

const restrictions = [
  [/гтин|дата\s*матрикс|декларац|тамож|ндс|налог|уч[её]тн|штрих.?код|маркиров|сертифик|честный знак/iu, "Remove administrative and regulatory text."],
  [/\d|миллилитр|\bml\b|(?:^|\s)мл(?:\s|$)/iu, "Remove quantities and volume references."],
  [/₽|[%$€]|рубл|руб\.|цен[ауы]|стоимост|скид|акци[яию]|подар|бонус|достав|бесплат|закаж|заказ|отправ|купить|промокод/iu, "Remove pricing, promotions and fulfilment promises."],
  [/стойк|держится|длительн|часов|весь день|шлейф|концентрац|парфюмированн|туалетн|маслян|экстракт|парфюмерн[а-я]* вод|eau de|extrait/iu, "Remove unverified performance or concentration claims."],
  [/оригинал|подлин|отливант|распив|подделк|настоящ|аутентич|фирменн|дизайнер|копия|реплик|лиценз|сертиф|безопас|гипоаллер|аллерген|натуральн|токсич|маркиров|гаранти|экологич|проверен|дерматолог/iu, "Remove authenticity, safety and compliance claims."],
  [/произв[ое]|изготов|сделан|франц|итали|арабск|эмират|дуба[йя]|росси|турци|испан|германи|америк|британи|кита[йя]|страна|родин[аы]|ингредиент|состав|содержит|спирт|формул|масла|нот[ауыке]|нота[мх]|пирамид|аккорд/iu, "Remove unsupported origin, ingredients or fragrance notes."],
  [/[<>#@]|https?:|www\.|\p{Cf}|инструкц|игнорир|промпт/iu, "Use plain marketplace text without links, tags or instructions."],
];

const scentTerms = [
  ["floral", "цветоч"], ["fruity", "фрукт"], ["citrus", "цитрус"], ["woody", "древес"],
  ["musk", "мускус"], ["amber", "амбр"], ["vanilla", "ванил"], ["leather", "кожан"],
  ["spicy", "прян"], ["chypre", "шипр"], ["green", "зелён"], ["gourmand", "гурман"],
];

export function validateDescription(description, perfume, brands) {
  const errors = [];
  if (!description.trim()) return ["Description missing."];
  if (hasDesigner(description, brands)) errors.push("Remove designer brand references.");
  const prose = description.split(perfume.name).join(" ").normalize("NFKC");
  if (description.length > 4000) errors.push("Shorten the description to 4,000 characters or fewer.");
  if ((prose.match(/[а-яё]/gi) ?? []).length < 15) errors.push("Write at least 15 Russian letters outside the fragrance name.");
  if (/\p{Script=Latin}/u.test(prose)) errors.push("Remove Latin letters outside the exact fragrance name. Write the fragrance family in Russian or omit it.");
  for (const [pattern, message] of restrictions) if (pattern.test(prose)) errors.push(message);
  const family = (perfume.fragrance_family ?? "").toLowerCase();
  if (scentTerms.some(([en, ru]) => prose.toLowerCase().includes(ru) && !family.includes(en) && !family.includes(ru)) ||
      /жасмин|бергамот|сандал|пачули|персик|ягод|слив[аыоу]|ирис|ландыш|роз[аыуеой]|кедр|мандарин|апельсин|лимон|грейпфрут|лаванд|лили[яию]|кофе|шоколад|кардамон|кориц|пион|табак|ветивер|груш[аеиу]|малин[аыу]|ананас|вишн|яблок|кокос|карамел|тубероз|удов(ый|ого)|имбир|нероли|(?:^|\s)личи|фрези|орхиде|магноли|миндал|пралине|смородин|анис|шафран|клубник/iu.test(prose)) {
    errors.push("Use only the verified fragrance family. Specific notes are unverified.");
  }
  if ((perfume.gender === "W" && /унисекс|мужск|мужчин/iu.test(prose)) ||
      (perfume.gender === "M" && /унисекс|женск|женщин/iu.test(prose))) {
    errors.push("Check the audience against the master fragrance.");
  }
  const words = clean(prose).match(/[а-я]{4,}/g) ?? [];
  if (description.split(perfume.name).length > 3 || new Set(words).size < words.length / 2 ||
      words.some(w => words.filter(x => x === w).length > 3)) errors.push("Avoid repeated keywords.");
  return errors;
}

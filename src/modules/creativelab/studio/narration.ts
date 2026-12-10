/**
 * Works out what each spoken line is about, so the picture can match it. Keyword rules for Punjabi, Hindi and
 * English: no AI request, no cost. A line nothing matches is "general" and gets the next good interior shot.
 */
export type Topic =
  | 'opening' | 'closing' | 'map' | 'amenities' | 'homes' | 'entrance' | 'living' | 'dining' | 'kitchen'
  | 'bedroom' | 'bathroom' | 'balcony' | 'light' | 'exterior' | 'general';

// most specific first: a line about the location also names a hospital or a mall
const RULES: Array<[Topic, RegExp]> = [
  ['map', /ਏਅਰਪੋਰਟ|ਸੈਕਟਰ|ਹਸਪਤਾਲ|ਨੇੜੇ|एयरपोर्ट|सेक्टर|अस्पताल|नज़दीक|पास ही|airport|sector|hospital|nearby|minutes away|location/i],
  ['amenities', /ਕਲੱਬ|ਜਿੰਮ|ਪਾਰਕਿੰਗ|ਸਕਿਓਰਿਟੀ|ਗਾਰਡਨ|क्लब|जिम|पार्किंग|सिक्योरिटी|गार्डन|club ?house|gym|parking|security|amenit/i],
  ['bathroom', /ਬਾਥਰੂਮ|ਗੁਸਲ|बाथरूम|स्नानघर|bath ?room/i],
  ['bedroom', /ਬੈੱਡਰੂਮ|ਬੈਡਰੂਮ|ਸੌਣ ਵਾਲ|बेडरूम|शयनकक्ष|bed ?room/i],
  ['kitchen', /ਰਸੋਈ|ਕਿਚਨ|रसोई|किचन|kitchen/i],
  ['dining', /ਡਾਇਨਿੰਗ|डाइनिंग|dining/i],
  ['living', /ਲਿਵਿੰਗ|ਬੈਠਕ|लिविंग|बैठक|living room|drawing room/i],
  ['balcony', /ਬਾਲਕੋਨੀ|ਬਾਲਕਨੀ|ਟੈਰੇਸ|बालकनी|बालकोनी|balcon|terrace/i],
  ['light', /ਰੌਸ਼ਨੀ|ਰੋਸ਼ਨੀ|ਹਵਾਦਾਰ|रोशनी|हवादार|natural light|sunlight|ventilation/i],
  ['homes', /ਬੀ ?ਐੱਚ ?ਕੇ|बी ?एच ?के|\bBHK\b/i],
  ['entrance', /ਅੰਦਰ|ਦਰਵਾਜ਼|अंदर|प्रवेश|inside|entrance|step in/i],
  ['exterior', /ਬਾਹਰੀ|ਫਰੰਟ|बाहरी|exterior|elevation|front/i],
];

export function topicOf(line: string): Topic {
  return RULES.find(([, re]) => re.test(line))?.[0] ?? 'general';
}

/** The first line introduces the property and the last one closes, whatever words they use */
export function topics(lines: string[]): Topic[] {
  return lines.map((l, i) => (i === 0 ? 'opening' : i === lines.length - 1 ? 'closing' : topicOf(l)));
}

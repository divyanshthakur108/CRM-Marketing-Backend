import { runFfmpeg } from '../utils/ffmpeg.js';
import fs from 'fs';
import path from 'path';

async function testDevanagari() {
  const fontsDir = path.resolve('assets/fonts').replace(/\\/g, '/').replace(':', '\\:');
  const assPath = path.resolve('test_deva.ass');
  const outJpg = path.resolve('test_deva_frame.jpg');

  const assContent = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: LuxuryCaption,Noto Sans Devanagari,64,&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,3,4,2,64,64,420,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:05.00,LuxuryCaption,,0,0,0,,यहाँ सनराइज़ व्यू और शानदार स्पेस
`;

  fs.writeFileSync(assPath, assContent, 'utf8');
  const escapedAss = assPath.replace(/\\/g, '/').replace(':', '\\:');

  await runFfmpeg([
    '-y',
    '-f', 'lavfi',
    '-i', 'color=c=0x111827:s=1080x1920:d=1',
    '-filter_complex', `[0:v]ass='${escapedAss}':fontsdir='${fontsDir}'[vout]`,
    '-map', '[vout]',
    '-vframes', '1',
    outJpg,
  ]);
  console.log('SUCCESS! Output generated at:', outJpg);
}

testDevanagari().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});

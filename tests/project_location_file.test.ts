import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { cleanReading, readLocationFromFile } from '../src/modules/projects/locationFromFile.js';

describe('cleanReading', () => {
  it('keeps an address that is written in the file, with city and state added once', () => {
    const r = cleanReading({ address: 'Sector 117, Mohali', city: 'Mohali', state: 'Punjab', pincode: '160 055', evidence: 'Site office: Sector 117, Mohali' });
    expect(r).toEqual({ found: true, address: 'Sector 117, Mohali, Punjab', pincode: '160055', evidence: 'Site office: Sector 117, Mohali' });
  });

  it('reports nothing found when the AI cannot quote the text it read', () => {
    expect(cleanReading({ address: 'Sector 117, Mohali', evidence: '' }).found).toBe(false);
    expect(cleanReading({ address: null, city: null }).found).toBe(false);
    expect(cleanReading('nonsense').found).toBe(false);
  });

  it('drops a PIN code that is not six digits', () => {
    expect(cleanReading({ city: 'Mohali', pincode: '98765', evidence: 'Mohali' })).toMatchObject({ found: true, address: 'Mohali', pincode: '' });
  });
});

describe('readLocationFromFile', () => {
  const answer = { address: 'Sector 82', city: 'Mohali', evidence: 'Sector 82, Mohali' };

  it('sends a photo to the AI as a JPEG', async () => {
    const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#fff' } }).png().toBuffer();
    let sent = '';
    const r = await readLocationFromFile({ buffer: png, mimetype: 'image/png' }, async (_prompt, file) => {
      sent = file.mimeType;
      return answer;
    });
    expect(sent).toBe('image/jpeg');
    expect(r).toMatchObject({ found: true, address: 'Sector 82, Mohali' });
  });

  it('sends a PDF as it is', async () => {
    let sent = '';
    await readLocationFromFile({ buffer: Buffer.from('%PDF-1.4 test'), mimetype: 'application/pdf' }, async (_prompt, file) => {
      sent = file.mimeType;
      return answer;
    });
    expect(sent).toBe('application/pdf');
  });

  it('refuses other files without using an AI request', async () => {
    let calls = 0;
    const read = async () => {
      calls++;
      return answer;
    };
    await expect(readLocationFromFile({ buffer: Buffer.from('hello'), mimetype: 'text/plain' }, read)).rejects.toThrow(/photo .* PDF/i);
    await expect(readLocationFromFile({ buffer: Buffer.from('not a pdf'), mimetype: 'application/pdf' }, read)).rejects.toThrow(/PDF/);
    await expect(readLocationFromFile({ buffer: Buffer.from('not an image'), mimetype: 'image/jpeg' }, read)).rejects.toThrow(/could not be opened/);
    expect(calls).toBe(0);
  });
});

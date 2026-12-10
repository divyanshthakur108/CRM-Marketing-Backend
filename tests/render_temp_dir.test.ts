import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { useTempDir } from '../src/config/tempDir.js';

describe('RENDER_TEMP_DIR', () => {
  it('creates the folder and points the temp settings at it', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-'));
    const vars: NodeJS.ProcessEnv = {};
    const dir = path.join(base, 'render');
    expect(useTempDir(dir, vars)).toBe(path.resolve(dir));
    expect(fs.existsSync(dir)).toBe(true);
    expect(vars).toMatchObject({ TEMP: path.resolve(dir), TMP: path.resolve(dir), TMPDIR: path.resolve(dir) });
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('changes nothing when it is not set or cannot be made', () => {
    const vars: NodeJS.ProcessEnv = { TEMP: 'keep' };
    expect(useTempDir('', vars)).toBeNull();
    expect(useTempDir(undefined, vars)).toBeNull();
    // a path below a file can never be created
    const file = path.join(os.tmpdir(), `rt-file-${Date.now()}`);
    fs.writeFileSync(file, 'x');
    expect(useTempDir(path.join(file, 'sub'), vars)).toBeNull();
    expect(vars.TEMP).toBe('keep');
    fs.rmSync(file);
  });
});

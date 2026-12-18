import { expect, it, vi } from 'vitest';
import { dropFiles } from './dragDrop.js';

const setInputFiles = vi.hoisted(() => vi.fn());

vi.mock('../browserManager.js', () => ({
  browserManager: { getPage: () => ({ page: { locator: () => ({ setInputFiles }) } }) },
}));

const args = { pageId: 'page', selector: 'input', files: ['/tmp/archive.zip'], timeoutMs: 3000 };

it('explains which machine must have the file when Playwright rejects a large CDP upload', async () => {
  const message =
    'locator.setInputFiles: Cannot transfer files larger than 50Mb to a browser not co-located with the server';
  setInputFiles.mockRejectedValueOnce(new Error(message));

  const result = await dropFiles(args);
  expect(result.isError).toBe(true);
  const [content] = result.content;
  if (content?.type !== 'text') throw new Error('Expected a text error');
  expect(content.text).toContain(message);
  expect(content.text).toContain('DOM.setFileInputFiles');
  expect(content.text).toContain('browser host');
  expect(setInputFiles).toHaveBeenCalledTimes(1);
});

it('preserves the existing hint for unrelated upload errors', async () => {
  setInputFiles.mockRejectedValueOnce(new Error('Timeout waiting for selector'));
  const result = await dropFiles(args);
  const [content] = result.content;
  if (content?.type !== 'text') throw new Error('Expected a text error');
  expect(content.text).toContain('timeoutMs');
  expect(content.text).not.toContain('DOM.setFileInputFiles');
});

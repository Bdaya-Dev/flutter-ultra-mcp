import type { z } from 'zod';
import { browserManager } from '../browserManager.js';
import type { dragSchema, dropFilesSchema } from '../schemas.js';
import type { ToolReturn } from '../watchdog.js';
import { ok, fail, tryFormatError } from '../result.js';

export async function drag(args: z.infer<typeof dragSchema>): Promise<ToolReturn> {
  try {
    const rec = browserManager.getPage(args.pageId);
    await rec.page.dragAndDrop(args.source, args.target, {
      timeout: args.timeoutMs,
      ...(args.sourcePosition !== undefined ? { sourcePosition: args.sourcePosition } : {}),
      ...(args.targetPosition !== undefined ? { targetPosition: args.targetPosition } : {}),
    });
    return ok({ dragged: args.source, droppedOn: args.target });
  } catch (err) {
    const { message, hint } = tryFormatError(err);
    return fail(`drag failed: ${message}`, hint);
  }
}

export async function dropFiles(args: z.infer<typeof dropFilesSchema>): Promise<ToolReturn> {
  try {
    const rec = browserManager.getPage(args.pageId);
    const locator = rec.page.locator(args.selector);
    await locator.setInputFiles(args.files, { timeout: args.timeoutMs });
    return ok({ droppedFiles: args.files, onto: args.selector });
  } catch (err) {
    const { message, hint } = tryFormatError(err);
    if (message.includes('Cannot transfer files larger than 50Mb to a browser not co-located')) {
      return fail(
        `drop_files failed: ${message}`,
        'Playwright treats a CDP connection as remote even on the same machine. ' +
          'If the file is already on the browser host, a CDP client can use DOM.setFileInputFiles ' +
          'with the input node and the absolute path on that host. This does not transfer the file.',
      );
    }
    return fail(`drop_files failed: ${message}`, hint);
  }
}

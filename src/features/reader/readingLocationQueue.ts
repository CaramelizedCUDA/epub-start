import { saveReadingLocation } from '../../lib/tauri';
import { createKeyedSerialQueue } from '../../lib/keyedSerialQueue';

type SaveReadingLocationArgs = Parameters<typeof saveReadingLocation>[0];

const queue = createKeyedSerialQueue();

/** Saves reading locations for one book in call order; a failure never blocks later saves. */
export function saveReadingLocationInOrder(
  args: SaveReadingLocationArgs,
): ReturnType<typeof saveReadingLocation> {
  return queue(args.bookId, () => saveReadingLocation(args));
}

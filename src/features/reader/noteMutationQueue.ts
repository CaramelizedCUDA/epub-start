import { deleteNote, updateNote } from '../../lib/tauri';
import { createKeyedSerialQueue } from '../../lib/keyedSerialQueue';

type UpdateNoteArgs = Parameters<typeof updateNote>[0];

const queue = createKeyedSerialQueue();

/** Serializes updates and deletes of one note so the last user action wins. */
export function updateNoteInOrder(args: UpdateNoteArgs): ReturnType<typeof updateNote> {
  return queue(args.note.id, () => updateNote(args));
}

export function deleteNoteInOrder(noteId: string): ReturnType<typeof deleteNote> {
  return queue(noteId, () => deleteNote(noteId));
}

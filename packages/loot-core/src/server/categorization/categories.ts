import * as db from '#server/db';
import type { NoteEntity } from '#types/models';

import type { CategorizationCategory } from './embedding';

/**
 * Load the category catalog handed to the LLM judge: every live category
 * (hidden ones included, since a hidden category is still a valid prediction)
 * together with the note that describes it, if any.
 *
 * This used to live in the Node API layer, where it was built from
 * `getCategories`/`getNote`. Reading the budget directly keeps the judge
 * working for every host that runs loot-core.
 */
export async function getCategorizationCategories(): Promise<
  CategorizationCategory[]
> {
  const [categories, notes] = await Promise.all([
    db.getCategories(),
    db.all<Pick<NoteEntity, 'id' | 'note'>>(
      'SELECT id, note FROM notes WHERE note IS NOT NULL',
    ),
  ]);

  const notesById = new Map(
    notes
      .filter(note => typeof note.note === 'string' && note.note.trim() !== '')
      .map(note => [note.id, note.note.trim()]),
  );

  return categories.map(category => {
    const note = notesById.get(category.id);
    return note
      ? {
          id: category.id,
          name: category.name,
          group: category.cat_group,
          note,
        }
      : { id: category.id, name: category.name, group: category.cat_group };
  });
}

import { beforeEach, describe, expect, it } from 'vitest';

import * as db from '#server/db';

import { getCategorizationCategories } from './categories';

describe('categorization category catalog', () => {
  beforeEach(async () => {
    await global.emptyDatabase()();

    await db.insertCategoryGroup({ id: 'group', name: 'Daily' });
    await db.insertCategory({
      id: 'groceries',
      name: 'Groceries',
      cat_group: 'group',
    });
    await db.insertCategory({
      id: 'secret',
      name: 'Secret Fund',
      cat_group: 'group',
      hidden: 1,
    });
    await db.insertCategory({
      id: 'gone',
      name: 'Deleted',
      cat_group: 'group',
      tombstone: 1,
    });
  });

  it('lists every live category with its group, hidden ones included', async () => {
    const categories = await getCategorizationCategories();

    expect(categories.map(category => category.id).sort()).toEqual([
      'groceries',
      'secret',
    ]);
    expect(categories.find(category => category.id === 'groceries')).toEqual({
      id: 'groceries',
      name: 'Groceries',
      group: 'group',
    });
  });

  it('includes a category note when one is set', async () => {
    await db.update('notes', { id: 'groceries', note: 'Weekly shop' });

    const categories = await getCategorizationCategories();

    expect(categories.find(category => category.id === 'groceries')).toEqual({
      id: 'groceries',
      name: 'Groceries',
      group: 'group',
      note: 'Weekly shop',
    });
  });

  it('leaves the note out when it is missing or blank', async () => {
    await db.update('notes', { id: 'groceries', note: '   ' });
    await db.update('notes', { id: 'not-a-category', note: 'ignored' });

    const categories = await getCategorizationCategories();

    for (const category of categories) {
      expect(category).not.toHaveProperty('note');
    }
  });
});

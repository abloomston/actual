import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OpenRouter } from '@openrouter/sdk';
import type { ChatResult } from '@openrouter/sdk/models';
import { describe, expect, it, vi } from 'vitest';

import type { CategorizationTransaction } from '#server/transactions/categorization-plugins';

import {
  buildLlmJudgeMessages,
  createLlmJudgePlugin,
  createOpenRouterPlugin,
  DEFAULT_LLM_JUDGE_MAX_TOKENS,
  DEFAULT_LLM_JUDGE_MODEL,
  OPENROUTER_LOG_FILE_ENV_VAR,
} from './index';
import type {
  CategorizationCategory,
  LlmJudgeReference,
  OpenRouterChatRequest,
  OpenRouterChatTransport,
} from './index';

// Judge tests inject their own transports; keep the default /tmp log clean and
// let the one logging test point the logger at a fixture file.
process.env[OPENROUTER_LOG_FILE_ENV_VAR] = 'off';

const categories: CategorizationCategory[] = [
  { id: 'dining', name: 'Dining', group: 'Expenses' },
  {
    id: 'groceries',
    name: 'Groceries',
    group: 'Expenses',
    note: 'Food bought to prepare meals at home.',
  },
];

const transaction = {
  id: 'transaction-id',
  account: 'checking',
  date: '2026-01-01',
  amount: -4200,
  imported_payee: 'Coffee House',
  notes: 'Team breakfast',
  raw_synced_data: '{"merchant_type":"cafe"}',
} satisfies CategorizationTransaction;

const reference: LlmJudgeReference = {
  categoryId: 'dining',
  categoryName: 'Dining',
  similarity: 0.91,
  transaction: {
    id: 'reference-id',
    account: 'checking',
    date: '2025-12-01',
    amount: -3500,
    category: 'dining',
    imported_payee: 'Local Cafe',
  },
};

describe('LLM judge categorization plugin', () => {
  it('returns the model category, reasoning, and confidence', async () => {
    const transport = vi.fn<OpenRouterChatTransport>(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              reasoning:
                'The payee and merchant data indicate a cafe purchase.',
              category: 'dining',
              confidence: 0.94,
            }),
          },
        },
      ],
    }));
    const base = createOpenRouterPlugin({ transport });
    const plugin = createLlmJudgePlugin({
      base,
      categories,
      promptCacheKey: 'budget-a-judge',
    });

    await expect(plugin.judgeTransaction(transaction)).resolves.toEqual({
      reasoning: 'The payee and merchant data indicate a cafe purchase.',
      category: 'dining',
      confidence: 0.94,
    });
    await expect(plugin.categorize(transaction, [])).resolves.toEqual({
      reasoning: 'The payee and merchant data indicate a cafe purchase.',
      category: 'dining',
      confidence: 0.94,
    });

    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('puts stable prompt content before changing examples and transaction data', async () => {
    let request: OpenRouterChatRequest | undefined;
    const transport = vi.fn<OpenRouterChatTransport>(async capturedRequest => {
      request = capturedRequest;
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                reasoning: 'The examples support dining.',
                category: 'dining',
                confidence: 0.8,
              }),
            },
          },
        ],
      };
    });
    const base = createOpenRouterPlugin({ transport });
    const plugin = createLlmJudgePlugin({
      base,
      categories,
      promptCacheKey: 'budget-a-judge',
    });

    await plugin.judgeTransaction(transaction, [reference]);

    expect(DEFAULT_LLM_JUDGE_MODEL).toBe('google/gemini-3.5-flash-lite');
    expect(DEFAULT_LLM_JUDGE_MAX_TOKENS).toBe(2000);
    expect(request?.model).toBe(DEFAULT_LLM_JUDGE_MODEL);
    expect(request?.maxTokens).toBe(DEFAULT_LLM_JUDGE_MAX_TOKENS);
    expect(request?.promptCacheKey).toBe('budget-a-judge');
    expect(request?.provider).toEqual({ zdr: true });
    expect(request?.promptCacheOptions).toEqual({ mode: 'explicit' });
    expect(request?.responseFormat).toMatchObject({
      type: 'json_schema',
      jsonSchema: { name: 'transaction_categorization', strict: true },
    });

    const serializedMessages = JSON.stringify(request?.messages);
    expect(serializedMessages.indexOf('Category catalog')).toBeLessThan(
      serializedMessages.indexOf('Reference transactions'),
    );
    expect(serializedMessages.indexOf('Reference transactions')).toBeLessThan(
      serializedMessages.indexOf('Transaction to categorize'),
    );
    expect(serializedMessages).toContain('groceries');
    expect(serializedMessages).toContain(
      'Food bought to prepare meals at home.',
    );
    // The field allowlist keeps raw_synced_data out of the prompt; it re-states
    // fields the entity already carries and is over half of a live object.
    expect(serializedMessages).not.toContain('raw_synced_data');

    const systemMessage = request?.messages[0];
    expect(systemMessage?.role).toBe('system');
    expect(JSON.stringify(systemMessage)).toContain('promptCacheBreakpoint');
  });

  it('omits reasoning and temperature from the default judge request', async () => {
    let request: OpenRouterChatRequest | undefined;
    const transport = vi.fn<OpenRouterChatTransport>(async capturedRequest => {
      request = capturedRequest;
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                reasoning: 'The payee matches a cafe.',
                category: 'dining',
                confidence: 0.9,
              }),
            },
          },
        ],
      };
    });
    const plugin = createLlmJudgePlugin({
      base: createOpenRouterPlugin({ transport }),
      categories,
    });

    await plugin.judgeTransaction(transaction);

    // The keys must be absent from the outgoing body, not serialized as null.
    expect(request).not.toHaveProperty('temperature');
    expect(request).not.toHaveProperty('reasoning');
    expect(Object.keys(request ?? {})).not.toContain('temperature');
    expect(Object.keys(request ?? {})).not.toContain('reasoning');
    expect(JSON.stringify(request)).not.toContain('"temperature"');
    // Gemini 3.x thinking is mandatory, and OpenRouter rejects effort "none",
    // so the judge must never ask for either.
    expect(JSON.stringify(request)).not.toContain('effort');
  });

  it('sends an explicit temperature and maxTokens override', async () => {
    let request: OpenRouterChatRequest | undefined;
    const transport = vi.fn<OpenRouterChatTransport>(async capturedRequest => {
      request = capturedRequest;
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                reasoning: 'Groceries payee.',
                category: 'groceries',
                confidence: 0.85,
              }),
            },
          },
        ],
      };
    });
    const plugin = createLlmJudgePlugin({
      base: createOpenRouterPlugin({ transport }),
      categories,
      llmModel: 'openai/gpt-4.1-mini',
      maxTokens: 1200,
      temperature: 0,
    });

    await plugin.judgeTransaction(transaction);

    expect(request?.model).toBe('openai/gpt-4.1-mini');
    expect(request?.temperature).toBe(0);
    expect(request?.maxTokens).toBe(1200);
  });

  it('parses the verdict when the model returns thinking alongside content', async () => {
    const transport = vi.fn<OpenRouterChatTransport>(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              reasoning: 'Reference transactions were also cafe purchases.',
              category: 'dining',
              confidence: 0.92,
            }),
            reasoning:
              'The payee is a coffee house and the amount is small, so this is dining out.',
          },
        },
      ],
    }));
    const plugin = createLlmJudgePlugin({
      base: createOpenRouterPlugin({ transport }),
      categories,
    });

    await expect(
      plugin.judgeTransaction(transaction, [reference]),
    ).resolves.toEqual({
      reasoning: 'Reference transactions were also cafe purchases.',
      category: 'dining',
      confidence: 0.92,
    });
    expect(plugin.llmModel).toBe(DEFAULT_LLM_JUDGE_MODEL);
  });

  it('fails clearly when thinking exhausts the completion budget', async () => {
    // This is what a Gemini 3.x response looks like when the whole
    // max_tokens budget is spent on reasoning: finish_reason "length" and
    // empty content, which the built-in transport maps to a null content.
    const openRouter = new OpenRouter({ apiKey: 'test-key' });
    const chatSend = vi.spyOn(openRouter.chat, 'send').mockResolvedValue({
      id: 'chat-completion-id',
      created: 0,
      model: DEFAULT_LLM_JUDGE_MODEL,
      object: 'chat.completion',
      systemFingerprint: null,
      choices: [
        {
          index: 0,
          finishReason: 'length',
          message: { role: 'assistant', content: '', reasoning: '...' },
        },
      ],
    } satisfies ChatResult);
    const plugin = createLlmJudgePlugin({
      base: createOpenRouterPlugin({ logFile: false, openRouter }),
      categories,
    });

    await expect(plugin.judgeTransaction(transaction)).rejects.toThrow(
      'LLM judge returned no message content',
    );
    await expect(plugin.categorize(transaction, [])).rejects.toThrow(
      'LLM judge returned no message content',
    );

    // The SDK transport is the last stop before the wire, so this is where the
    // omitted keys have to still be omitted.
    const sentRequest = chatSend.mock.calls[0]?.[0];
    expect(sentRequest?.chatRequest).toEqual(
      expect.objectContaining({
        model: DEFAULT_LLM_JUDGE_MODEL,
        maxTokens: DEFAULT_LLM_JUDGE_MAX_TOKENS,
        provider: { zdr: true },
      }),
    );
    expect(sentRequest?.chatRequest).not.toHaveProperty('temperature');
    expect(sentRequest?.chatRequest).not.toHaveProperty('reasoning');
  });

  it('rejects a category ID that was not supplied in the catalog', async () => {
    const base = createOpenRouterPlugin({
      transport: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                reasoning: 'Unknown category.',
                category: 'not-a-category',
                confidence: 1,
              }),
            },
          },
        ],
      }),
    });
    const plugin = createLlmJudgePlugin({ base, categories });

    await expect(plugin.judgeTransaction(transaction)).rejects.toThrow(
      'invalid categorization result',
    );
  });

  it('logs why a successful request produced no category', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'actual-llm-judge-log-'));
    const logFile = join(dir, 'openrouter.log');
    const bases: OpenRouterChatTransport[] = [
      // Thinking ate the completion budget: content comes back empty.
      async () => ({ choices: [{ message: { content: '' } }] }),
      // The model ignored the response format.
      async () => ({ choices: [{ message: { content: 'not json' } }] }),
    ];

    for (const transport of bases) {
      const base = createOpenRouterPlugin({ logFile, transport });
      const plugin = createLlmJudgePlugin({ base, categories });
      await expect(
        plugin.judgeTransaction(transaction, [reference]),
      ).rejects.toThrow();
    }

    const contents = await readFile(logFile, 'utf8');
    const entries = contents
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line) as Record<string, unknown>);
    const failures = entries.filter(entry => entry.event === 'judge.error');

    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatchObject({
      level: 'error',
      pluginId: 'actual-openrouter-base-llm-judge',
      model: DEFAULT_LLM_JUDGE_MODEL,
      transactionId: 'transaction-id',
      referenceCount: 1,
      categoryCount: 2,
      maxTokens: DEFAULT_LLM_JUDGE_MAX_TOKENS,
      contentChars: 0,
      error: { message: 'LLM judge returned no message content' },
    });
    expect(failures[1]).toMatchObject({
      contentChars: 8,
      error: { message: 'LLM judge returned invalid JSON' },
    });
    // Plugin construction stays quiet when the env var opts out of the default
    // log and the caller supplies a path explicitly.
    expect(entries.filter(entry => entry.event === 'plugin.init')).toHaveLength(
      2,
    );

    await rm(dir, { recursive: true, force: true });
  });
});

const SAMPLE_IMPORTED_PAYEE =
  'Example Brokerage Payout X Index Municipal Bond Fund Beta 1';
const SAMPLE_ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const SAMPLE_PAYEE_ID = '00000000-0000-4000-8000-000000000002';
const SAMPLE_IMPORTED_ID = 'imported-id-00000000000000000000000000000000000000';

/**
 * A `raw_synced_data` blob shaped like a bank import's: it re-states fields the
 * entity already has, and `memo` pads it to the size the allowlist strips.
 */
function sampleSyncedData(memo: string): string {
  return JSON.stringify({
    booked: true,
    sortOrder: 1700000000000,
    date: '2025-07-15',
    payeeName: SAMPLE_IMPORTED_PAYEE,
    notes: memo,
    transactionAmount: 123456,
    transactionId: SAMPLE_IMPORTED_ID,
    transactedDate: '2025-07-14',
    postedDate: '2025-07-15',
    account: { id: SAMPLE_ACCOUNT_ID, name: 'Test Checking One' },
    cleared: true,
    amount: 123456,
    imported_payee: SAMPLE_IMPORTED_PAYEE,
    payee: SAMPLE_PAYEE_ID,
  });
}

// A fully-populated transaction, invented for this file but calibrated to the
// byte counts PF-80 measured on a real judge call: its key-sorted serialization
// is 1,329 bytes, of which 691 are `raw_synced_data`, 406 are identifier and
// sync-flag fields, and 210 carry the decision. Those proportions are what the
// allowlist's saving depends on, so the calibration test below pins them instead
// of letting this fixture drift into a toy-sized object.
const sampleTransaction = {
  id: '00000000-0000-4000-8000-000000000003',
  account: SAMPLE_ACCOUNT_ID,
  date: '2025-07-15',
  amount: 12345678,
  payee: SAMPLE_PAYEE_ID,
  imported_payee: SAMPLE_IMPORTED_PAYEE,
  notes:
    'EXAMPLE BROKERAGE PAYOUT - X INDEX MUNICIPAL BOND FUND CASH SETTLEMENT REF 0000'.padEnd(
      86,
      '0',
    ),
  imported_id: SAMPLE_IMPORTED_ID,
  category: null,
  cleared: true,
  reconciled: false,
  tombstone: false,
  is_parent: false,
  is_child: false,
  // The columns a budget leaves empty arrive as null at runtime; undefined
  // stands for them here because the entity types them without null, and
  // key-sorted JSON renders either as null, so the measured size holds.
  parent_id: undefined,
  transfer_id: undefined,
  schedule: undefined,
  sort_order: undefined,
  starting_balance_flag: undefined,
  error: null,
  raw_synced_data: sampleSyncedData('P'.repeat(81)),
} satisfies CategorizationTransaction;

const SAMPLE_CATEGORY_NAMES = [
  'Side Income',
  'Groceries',
  'Dining Out',
  'Rent',
  'Utilities',
  'Transportation',
  'Home Maintenance',
  'Healthcare',
  'Personal Care',
  'Entertainment',
  'Travel',
  'Gifts',
  'Donations',
  'Insurance',
  'Taxes',
  'Debt Payments',
  'Savings',
  'Household Supplies',
  'Transfers',
];

const sampleCategories: CategorizationCategory[] = SAMPLE_CATEGORY_NAMES.map(
  (name, index) => ({
    id: `c${String(index).padStart(2, '0')}-7b1d-4086-a3e5-00000000000${index}`,
    name,
    group: index === 0 ? 'Income' : 'Expenses',
    ...(index === 1 ? { note: 'Food bought to prepare meals at home.' } : {}),
  }),
);

const SAMPLE_PAYEE_NAMES = [
  'SHOP ALPHA #00001',
  'TRANSIT APP *TRIP 000001',
  'TEST UTILITIES BILL',
  'CAFE BETA STORE 00001',
  'EXAMPLE BROKERAGE PAYOUTS X INDEX MUNICIPAL BOND FUND ALPHA',
  'MART GAMMA MKT*RT001',
  'FLIGHT CARRIER 00001234',
  'MUNICIPAL WATER AND SEWER WORKS',
  'PHARMACY DELTA 001',
  'LAUNDROMAT OAK STREET',
];

/** 66 references spread over the 19 fixture categories, as the embedding layer returns them. */
const sampleReferences: LlmJudgeReference[] = Array.from(
  { length: 66 },
  (_, index) => {
    const category = index % 19;
    const payee = SAMPLE_PAYEE_NAMES[index % SAMPLE_PAYEE_NAMES.length];
    return {
      categoryId: sampleCategories[category].id,
      categoryName: sampleCategories[category].name,
      // A full double, which is what a computed cosine score is in JavaScript
      // before the allowlist rounds it to 4 decimals.
      similarity: Math.sqrt(0.5 + index / 1000),
      transaction: {
        ...sampleTransaction,
        id: `r${String(index).padStart(3, '0')}-7b1d-4086-a3e5-000000000000`,
        category: sampleCategories[category].id,
        imported_payee: payee,
        notes: index % 3 === 0 ? 'AUTOPAY' : undefined,
        raw_synced_data:
          index % 4 === 0
            ? undefined
            : sampleSyncedData('P'.repeat((index % 9) * 12)),
        amount: -((index * 733) % 51000) - 250,
        date: `2025-0${(index % 9) + 1}-${String((index % 28) + 1).padStart(2, '0')}`,
      },
    };
  },
);

function messageTexts(messages: unknown): string[] {
  const texts: string[] = [];
  for (const message of messages as Array<{ content: unknown }>) {
    if (typeof message.content === 'string') {
      texts.push(message.content);
      continue;
    }
    if (Array.isArray(message.content)) {
      for (const part of message.content as Array<{ text?: unknown }>) {
        if (typeof part.text === 'string') {
          texts.push(part.text);
        }
      }
    }
  }
  return texts;
}

// The serialization the judge used before the allowlist: the same key-sorted
// JSON over the unfiltered objects.
function unfilteredJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(unfilteredJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    return `{${Object.keys(value)
      .sort()
      .map(
        key =>
          `${JSON.stringify(key)}:${unfilteredJson((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

describe('LLM judge message field allowlist', () => {
  it('calibrates the fixture to the byte counts measured in PF-80', () => {
    expect(byteLength(unfilteredJson(sampleTransaction))).toBe(1329);
  });

  it('sends the target transaction with only its decision fields', () => {
    const [, referencesText, segment] = messageTexts(
      buildLlmJudgeMessages(sampleCategories, sampleTransaction),
    );

    expect(referencesText).toBe('No reference transactions were retrieved.');
    expect(segment).toContain(`"imported_payee":"${SAMPLE_IMPORTED_PAYEE}"`);
    expect(segment).toContain('"date":"2025-07-15"');
    expect(segment).toContain('"amount":12345678');
    expect(segment).toContain('"notes":');

    for (const dropped of [
      'raw_synced_data',
      'account',
      'payee',
      'id',
      'imported_id',
      'transfer_id',
      'parent_id',
      'category',
      'schedule',
      'sort_order',
      'cleared',
      'reconciled',
      'tombstone',
      'is_parent',
      'is_child',
      'starting_balance_flag',
      'error',
    ]) {
      expect(segment).not.toContain(`"${dropped}"`);
    }
  });

  it('sends reference entries with their wrapper and only the decision fields', () => {
    const [system, segment, transactionText] = messageTexts(
      buildLlmJudgeMessages(
        sampleCategories,
        sampleTransaction,
        sampleReferences,
      ),
    );

    expect(segment.startsWith('Reference transactions,')).toBe(true);
    expect(transactionText.startsWith('Transaction to categorize:')).toBe(true);
    expect(system.startsWith('You are a careful')).toBe(true);
    expect(segment).toContain('"categoryId"');
    expect(segment).toContain('"categoryName":"Side Income"');
    expect(segment).toContain('"similarity":');
    expect(segment).toContain('"imported_payee":"SHOP ALPHA #00001"');
    expect(segment).not.toContain('raw_synced_data');
    expect(segment).not.toContain('"account"');
    expect(segment).not.toContain(`"${SAMPLE_ACCOUNT_ID}"`);
    expect(segment).not.toContain('"sort_order"');
  });

  it('rounds the retrieval similarity to four decimals', () => {
    const referencesText = (similarity: number): string =>
      messageTexts(
        buildLlmJudgeMessages(sampleCategories, sampleTransaction, [
          { ...reference, similarity },
        ]),
      )[1];

    expect(referencesText(0.7072123456789012)).toContain('"similarity":0.7072');
    expect(referencesText(0.98765432)).toContain('"similarity":0.9877');
    expect(referencesText(0.5)).toContain('"similarity":0.5');
    expect(referencesText(1)).toContain('"similarity":1');
    expect(referencesText(-0.00001)).toContain('"similarity":0');

    const all = messageTexts(
      buildLlmJudgeMessages(
        sampleCategories,
        sampleTransaction,
        sampleReferences,
      ),
    )[1];
    expect(all).not.toMatch(/"similarity":-?\d+\.\d{5}/);
  });

  it('still fails on a similarity that is gone or is not a number', () => {
    expect(() =>
      buildLlmJudgeMessages(sampleCategories, sampleTransaction, [
        { ...reference, similarity: undefined as unknown as number },
      ]),
    ).toThrow(/"reference\[0\]\.similarity" is required/);
    expect(() =>
      buildLlmJudgeMessages(sampleCategories, sampleTransaction, [
        { ...reference, similarity: Number.NaN },
      ]),
    ).toThrow(/"reference\[0\]\.similarity" must be a number/);
  });

  it('drops fields the entity grows later instead of passing them through', () => {
    const grown = {
      ...sampleTransaction,
      merchant_name: 'COFFEE HOUSE',
      payee_name: 'Coffee House',
    } as unknown as CategorizationTransaction & { merchant_name: string };

    const texts = messageTexts(
      buildLlmJudgeMessages(sampleCategories, grown),
    ).join('\n');

    expect(texts).not.toContain('COFFEE HOUSE');
    expect(texts).not.toContain('merchant_name');
    expect(texts).not.toContain('payee_name');
  });

  it('keeps the category catalog to the fields a judge can use', () => {
    const categories = [
      {
        id: 'groceries',
        name: 'Groceries',
        group: 'Expenses',
        note: 'Food bought to prepare meals at home.',
        is_income: false,
        tombstone: false,
        sort_order: 12,
        hidden: true,
      } as unknown as CategorizationCategory,
    ];

    const system = messageTexts(
      buildLlmJudgeMessages(categories, sampleTransaction),
    )[0];

    expect(system).toContain('"id":"groceries"');
    expect(system).toContain('"name":"Groceries"');
    expect(system).toContain('"group":"Expenses"');
    expect(system).toContain('"note":"Food bought to prepare meals at home."');
    expect(system).not.toContain('is_income');
    expect(system).not.toContain('tombstone');
    expect(system).not.toContain('sort_order');
    expect(system).not.toContain('hidden');
  });

  it('omits optional fields that are absent or null', () => {
    const bare: CategorizationTransaction = {
      id: 'bare-id',
      account: SAMPLE_ACCOUNT_ID,
      date: '2025-07-15',
      amount: 500,
      imported_payee: null as unknown as string,
      notes: undefined,
    };

    const [, , segment] = messageTexts(buildLlmJudgeMessages([], bare));

    expect(segment).toContain('Transaction to categorize:');
    expect(segment).toContain('"date":"2025-07-15"');
    expect(segment).toContain('"amount":500');
    expect(segment).not.toContain('imported_payee');
    expect(segment).not.toContain('notes');
  });

  it('fails instead of dropping a required transaction field', () => {
    // These fixtures are deliberately malformed: they stand for a transaction
    // whose structure changed, which must surface as an error.
    const missing = (
      overrides: Record<string, unknown> = {},
      omit: string[] = [],
    ) =>
      Object.fromEntries(
        Object.entries({ ...sampleTransaction, ...overrides }).filter(
          ([key]) => !omit.includes(key),
        ),
      ) as unknown as CategorizationTransaction;

    expect(() =>
      buildLlmJudgeMessages(sampleCategories, missing({}, ['date'])),
    ).toThrow(/"transaction\.date" is required/);
    expect(() =>
      buildLlmJudgeMessages(sampleCategories, missing({ amount: null })),
    ).toThrow(/"transaction\.amount" is required but is null/);
    expect(() =>
      buildLlmJudgeMessages(sampleCategories, missing({ date: 20261202 })),
    ).toThrow(/"transaction\.date" must be a string/);
  });

  it('fails instead of dropping a required reference field', () => {
    const { similarity: _similarity, ...withoutSimilarity } = reference;
    expect(() =>
      buildLlmJudgeMessages(sampleCategories, sampleTransaction, [
        withoutSimilarity as LlmJudgeReference,
      ]),
    ).toThrow(/"reference\[0\]\.similarity" is required/);

    expect(() =>
      buildLlmJudgeMessages(sampleCategories, sampleTransaction, [
        {
          ...reference,
          transaction: {
            id: 'no-fields',
          } as unknown as CategorizationTransaction,
        },
      ]),
    ).toThrow(/"reference\[0\]\.transaction\.amount" is required/);

    expect(() =>
      buildLlmJudgeMessages(sampleCategories, sampleTransaction, [
        { ...reference, similarity: 'high' as unknown as number },
      ]),
    ).toThrow(/"reference\[0\]\.similarity" must be a number/);
  });

  it('fails instead of sending a category whose id or name is gone', () => {
    expect(() =>
      buildLlmJudgeMessages(
        [{ name: 'Groceries' } as unknown as CategorizationCategory],
        sampleTransaction,
      ),
    ).toThrow(/"category\[0\]\.id" is required/);

    expect(() =>
      buildLlmJudgeMessages(
        [{ id: 'groceries', name: 7 } as unknown as CategorizationCategory],
        sampleTransaction,
      ),
    ).toThrow(/"category\[0\]\.name" must be a string/);
  });

  it('reports the failure rather than sending a degraded prompt', async () => {
    let calls = 0;
    const transport = vi.fn<OpenRouterChatTransport>(async () => {
      calls += 1;
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                reasoning: 'Nothing to go on.',
                category: null,
                confidence: 0,
              }),
            },
          },
        ],
      };
    });
    const plugin = createLlmJudgePlugin({
      base: createOpenRouterPlugin({ transport }),
      categories: sampleCategories,
    });
    const { date: _date, ...withoutDate } = sampleTransaction;

    await expect(
      plugin.judgeTransaction(
        withoutDate as unknown as CategorizationTransaction,
        sampleReferences,
      ),
    ).rejects.toThrow(/is required/);
    expect(calls).toBe(0);
  });

  it('shrinks a full-shaped judge request to its decision fields', () => {
    const before = [
      `Category catalog (the category field must contain one of these IDs):\n${unfilteredJson(sampleCategories)}`,
      `Reference transactions, grouped by their known category:\n${unfilteredJson(sampleReferences)}`,
      `Transaction to categorize:\n${unfilteredJson(sampleTransaction)}`,
    ];
    const after = messageTexts(
      buildLlmJudgeMessages(
        sampleCategories,
        sampleTransaction,
        sampleReferences,
      ),
    );

    // The system message keeps its static instructions, which the filtered
    // before/after cannot drop, so it is compared on its catalog part only.
    const [catalogBefore, referencesBefore, transactionBefore] = before;
    const [systemAfter, referencesAfter, transactionAfter] = after;
    const catalogAfter = systemAfter.slice(
      systemAfter.indexOf('Category catalog'),
    );

    expect(byteLength(catalogAfter)).toBe(byteLength(catalogBefore));
    expect(byteLength(transactionAfter)).toBeLessThan(
      byteLength(transactionBefore) / 5,
    );
    expect(byteLength(referencesAfter)).toBeLessThan(
      // Past 5x once similarity is capped at 4 decimals as well as filtered.
      byteLength(referencesBefore) / 5,
    );
    expect(
      byteLength(referencesAfter) +
        byteLength(transactionAfter) +
        byteLength(catalogAfter),
    ).toBeLessThan(
      (byteLength(referencesBefore) +
        byteLength(transactionBefore) +
        byteLength(catalogBefore)) /
        4,
    );
  });
});

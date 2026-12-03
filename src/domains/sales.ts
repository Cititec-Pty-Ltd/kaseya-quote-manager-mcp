import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { DomainHandler, CallToolResult } from '../utils/types.js';
import { getClient, getCredentials } from '../utils/client.js';
import { logger } from '../utils/logger.js';
import { quoteFull, type QuoteFullClient } from './quote-full.js';
import { credentialKey } from './product-search.js';
import { needsSearch, quoteSearch, quoteTemplateFind, type QuoteTemplateClient } from './quote-search.js';

const STATUS_HELP =
  'Quote status: 0 Draft, 1 Sent, 2 Viewed, 3 Won, 4 PendingApproval, 5 Approved, 90 Declined. ' +
  'A number, a name such as "Won", or a list of them.';

const STATUS_SCHEMA = {
  anyOf: [
    { type: 'number' },
    { type: 'string' },
    { type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'string' }] } },
  ],
};

function getTools(): Tool[] {
  return [
    {
      name: 'kqm_quote_full',
      description:
        'Get one quote with all its sections and line items in one call, by quote number (for example "Q-1001") ' +
        'or by numeric quote id. Use this to read or summarise a quote: kqm_quote_get needs the numeric id, and ' +
        'line items otherwise have to be listed section by section. Section titles are returned as plain text. Read-only.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: {
          quoteNumber: { type: 'string', description: 'The quote number people use, for example "Q-1001"' },
          id: { type: 'number', description: 'The numeric quote id (alternative to quoteNumber)' },
        },
      },
    },
    {
      name: 'kqm_quote_list',
      description:
        'List quotes. Read-only. Without the search filters (createdAfter, createdBefore, status, customerID, ' +
        'titleContains) this returns one raw page of up to pageSize (max 100) quotes, oldest first. With any of ' +
        'them it searches instead and returns short rows, newest first, up to limit (default 50). The Quote ' +
        'Manager API cannot filter by these itself, so the search reads the quote list from its newest end and ' +
        'filters it here; give createdAfter to keep it short.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: {
          quoteNumber: { type: 'string', description: "Filter by quoteNumber" },
          page: { type: 'number', description: "Page number (1-based). Not used by a search." },
          pageSize: { type: 'number', description: "Results per page (max 100). Not used by a search." },
          modifiedAfter: { type: 'string', description: "ISO 8601 timestamp; return only records modified after this time" },
          createdAfter: { type: 'string', description: 'Search: only quotes created at or after this ISO 8601 date or date-time, for example "2026-11-01" (a bare date is midnight UTC).' },
          createdBefore: { type: 'string', description: 'Search: only quotes created before this ISO 8601 date or date-time.' },
          status: { description: `Search: ${STATUS_HELP}`, ...STATUS_SCHEMA },
          customerID: { type: 'number', description: 'Search: only quotes for this Quote Manager customer id.' },
          titleContains: { type: 'string', description: 'Search: only quotes whose title contains every one of these words (any order, ignoring case).' },
          limit: { type: 'number', description: 'Search: most rows to return, newest first (default 50, max 200).' },
        },
      },
    },
    {
      name: 'kqm_quote_template_find',
      description:
        'Find the newest quote of a kind to use as a template for a new quote, and read it in full. Matches quotes ' +
        'whose title contains every word in titleContains (for example "Fortinet License Renewal", "Laptop", ' +
        '"Managed Services"), Won quotes by default, created in the last lookbackDays (default 365). Also returns ' +
        "the other candidates, and each template line with the product's current catalogue price so changed " +
        'prices stand out. Read-only: the Quote Manager API cannot create or copy quotes, so copy the template in ' +
        'Quote Manager itself.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: {
          titleContains: { type: 'string', description: 'Words from the title of the kind of quote you want.' },
          status: { description: `${STATUS_HELP} Default: 3 (Won).`, ...STATUS_SCHEMA },
          customerID: { type: 'number', description: "Only this customer's quotes (Quote Manager customer id)." },
          lookbackDays: { type: 'number', description: 'How many days back to look (default 365).' },
          count: { type: 'number', description: 'How many templates to read in full, newest first (default 1, max 5).' },
          withCurrentPrices: { type: 'boolean', description: "Add each product's current catalogue price to its lines (default true)." },
        },
        required: ['titleContains'],
      },
    },
    {
      name: 'kqm_quote_get',
      description: 'Get a single quote record by ID. Read-only.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: { id: { type: 'number', description: 'Quote ID' } },
        required: ['id'],
      },
    },
    {
      name: 'kqm_quote_section_list',
      description: 'List quote sections. Read-only. Returns up to pageSize (max 100) results per page.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: {
          quoteID: { type: 'number', description: "Filter by quoteID" },
          page: { type: 'number', description: "Page number (1-based)" },
          pageSize: { type: 'number', description: "Results per page (max 100)" },
        },
      },
    },
    {
      name: 'kqm_quote_section_get',
      description: 'Get a single quote section record by ID. Read-only.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: { id: { type: 'number', description: 'QuoteSection ID' } },
        required: ['id'],
      },
    },
    {
      name: 'kqm_quote_line_list',
      description: 'List quote line items. Read-only. Returns up to pageSize (max 100) results per page.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: {
          quoteSectionID: { type: 'number', description: "Filter by quoteSectionID" },
          page: { type: 'number', description: "Page number (1-based)" },
          pageSize: { type: 'number', description: "Results per page (max 100)" },
        },
      },
    },
    {
      name: 'kqm_quote_line_get',
      description: 'Get a single quote line item record by ID. Read-only.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: { id: { type: 'number', description: 'QuoteLine ID' } },
        required: ['id'],
      },
    },
    {
      name: 'kqm_sales_order_list',
      description: 'List sales orders. Read-only. Returns up to pageSize (max 100) results per page.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: {
          orderNumber: { type: 'string', description: "Filter by orderNumber" },
          page: { type: 'number', description: "Page number (1-based)" },
          pageSize: { type: 'number', description: "Results per page (max 100)" },
          modifiedAfter: { type: 'string', description: "ISO 8601 timestamp; return only records modified after this time" },
        },
      },
    },
    {
      name: 'kqm_sales_order_get',
      description: 'Get a single sales order record by ID. Read-only.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: { id: { type: 'number', description: 'SalesOrder ID' } },
        required: ['id'],
      },
    },
    {
      name: 'kqm_sales_order_line_list',
      description: 'List sales order line items. Read-only. Returns up to pageSize (max 100) results per page.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: {
          salesOrderID: { type: 'number', description: "Filter by salesOrderID" },
          page: { type: 'number', description: "Page number (1-based)" },
          pageSize: { type: 'number', description: "Results per page (max 100)" },
          modifiedAfter: { type: 'string', description: "ISO 8601 timestamp; return only records modified after this time" },
        },
      },
    },
    {
      name: 'kqm_sales_order_line_get',
      description: 'Get a single sales order line item record by ID. Read-only.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: { id: { type: 'number', description: 'SalesOrderLine ID' } },
        required: ['id'],
      },
    },
    {
      name: 'kqm_sales_order_payment_list',
      description: 'List sales order payments. Read-only. Returns up to pageSize (max 100) results per page.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: {
          salesOrderID: { type: 'number', description: "Filter by salesOrderID" },
          page: { type: 'number', description: "Page number (1-based)" },
          pageSize: { type: 'number', description: "Results per page (max 100)" },
          modifiedAfter: { type: 'string', description: "ISO 8601 timestamp; return only records modified after this time" },
        },
      },
    },
    {
      name: 'kqm_sales_order_payment_get',
      description: 'Get a single sales order payment record by ID. Read-only.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object' as const,
        properties: { id: { type: 'number', description: 'SalesOrderPayment ID' } },
        required: ['id'],
      },
    },
  ];
}

async function handleCall(toolName: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const client = await getClient();
  switch (toolName) {
    case 'kqm_quote_full': {
      logger.info('API call: quote full', { quoteNumber: args.quoteNumber, id: args.id });
      // The quote-number cache is keyed by a hash of the API key, never the key itself.
      const creds = getCredentials();
      const cacheKey = creds ? credentialKey(creds.apiKey) : undefined;
      const res = await quoteFull(client as unknown as QuoteFullClient, { quoteNumber: args.quoteNumber, id: args.id, cacheKey });
      if (!res.ok) return { content: [{ type: 'text', text: res.error }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(res.value, null, 2) }] };
    }
    case 'kqm_quote_template_find': {
      logger.info('API call: quote template find', { titleContains: args.titleContains, status: args.status });
      const res = await quoteTemplateFind(client as unknown as QuoteTemplateClient, args);
      if (!res.ok) return { content: [{ type: 'text', text: res.error }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(res.value, null, 2) }] };
    }
    case 'kqm_quote_list': {
      if (needsSearch(args)) {
        logger.info('API call: quote search', args);
        const found = await quoteSearch(client as unknown as QuoteTemplateClient, args);
        if (!found.ok) return { content: [{ type: 'text', text: found.error }], isError: true };
        return { content: [{ type: 'text', text: JSON.stringify(found.value, null, 2) }] };
      }
      logger.info('API call: quotes.list', args);
      const res = await client.quotes.list({ quoteNumber: args.quoteNumber as string | undefined, page: args.page as number | undefined, pageSize: args.pageSize as number | undefined, modifiedAfter: args.modifiedAfter as string | undefined });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_quote_get': {
      const id = args.id as number;
      logger.info('API call: quotes.get', { id });
      const res = await client.quotes.get(id);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_quote_section_list': {
      logger.info('API call: quoteSections.list', args);
      const res = await client.quoteSections.list({ quoteID: args.quoteID as number | undefined, page: args.page as number | undefined, pageSize: args.pageSize as number | undefined });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_quote_section_get': {
      const id = args.id as number;
      logger.info('API call: quoteSections.get', { id });
      const res = await client.quoteSections.get(id);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_quote_line_list': {
      logger.info('API call: quoteLines.list', args);
      const res = await client.quoteLines.list({ quoteSectionID: args.quoteSectionID as number | undefined, page: args.page as number | undefined, pageSize: args.pageSize as number | undefined });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_quote_line_get': {
      const id = args.id as number;
      logger.info('API call: quoteLines.get', { id });
      const res = await client.quoteLines.get(id);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_sales_order_list': {
      logger.info('API call: salesOrders.list', args);
      const res = await client.salesOrders.list({ orderNumber: args.orderNumber as string | undefined, page: args.page as number | undefined, pageSize: args.pageSize as number | undefined, modifiedAfter: args.modifiedAfter as string | undefined });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_sales_order_get': {
      const id = args.id as number;
      logger.info('API call: salesOrders.get', { id });
      const res = await client.salesOrders.get(id);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_sales_order_line_list': {
      logger.info('API call: salesOrderLines.list', args);
      const res = await client.salesOrderLines.list({ salesOrderID: args.salesOrderID as number | undefined, page: args.page as number | undefined, pageSize: args.pageSize as number | undefined, modifiedAfter: args.modifiedAfter as string | undefined });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_sales_order_line_get': {
      const id = args.id as number;
      logger.info('API call: salesOrderLines.get', { id });
      const res = await client.salesOrderLines.get(id);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_sales_order_payment_list': {
      logger.info('API call: salesOrderPayments.list', args);
      const res = await client.salesOrderPayments.list({ salesOrderID: args.salesOrderID as number | undefined, page: args.page as number | undefined, pageSize: args.pageSize as number | undefined, modifiedAfter: args.modifiedAfter as string | undefined });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'kqm_sales_order_payment_get': {
      const id = args.id as number;
      logger.info('API call: salesOrderPayments.get', { id });
      const res = await client.salesOrderPayments.get(id);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    default:
      return { content: [{ type: 'text', text: `Unknown tool: ${toolName}` }], isError: true };
  }
}

export const salesHandler: DomainHandler = { getTools, handleCall };

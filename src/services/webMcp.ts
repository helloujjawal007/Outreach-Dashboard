import { api } from '@/services/api';
import { CONTINENTS, COUNTRIES, POPULAR_CATEGORIES } from '@/data/scraperLocations';
import type { PageId } from '@/components/Sidebar';

export interface WebMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  execute: (args: Record<string, any>) => Promise<unknown> | unknown;
}

interface ModelContextLike {
  registerTool: (
    tool: WebMcpToolDefinition,
    options?: { signal?: AbortSignal }
  ) => Promise<void> | void;
}

function getModelContext(): ModelContextLike | null {
  if (typeof document !== 'undefined') {
    const docCtx = (document as unknown as { modelContext?: ModelContextLike }).modelContext;
    if (docCtx && typeof docCtx.registerTool === 'function') {
      return docCtx;
    }
  }
  if (typeof navigator !== 'undefined') {
    const navCtx = (navigator as unknown as { modelContext?: ModelContextLike }).modelContext;
    if (navCtx && typeof navCtx.registerTool === 'function') {
      return navCtx;
    }
  }
  return null;
}

export interface RegisterDashboardWebMcpOptions {
  navigateToPage: (page: PageId) => void;
  refreshStore?: () => Promise<void>;
}

/**
 * Registers Outreach Dashboard capabilities with Chrome WebMCP
 * (`document.modelContext.registerTool` with fallback to `navigator.modelContext.registerTool`).
 * Returns a cleanup function that aborts/unregisters all tools on unmount.
 */
export function registerDashboardWebMcpTools(
  options: RegisterDashboardWebMcpOptions
): () => void {
  const controller = new AbortController();
  const modelContext = getModelContext();

  const tools: WebMcpToolDefinition[] = [
    {
      name: 'navigate_dashboard_page',
      description:
        'Navigate to a specific section of the Outreach Dashboard (crm, builder, copilot, import, scraper, health, failures).',
      inputSchema: {
        type: 'object',
        properties: {
          page: {
            type: 'string',
            enum: ['crm', 'builder', 'copilot', 'import', 'scraper', 'health', 'failures'],
            description: 'Target dashboard page ID.',
          },
        },
        required: ['page'],
      },
      execute: ({ page }) => {
        options.navigateToPage(page as PageId);
        return { success: true, navigatedTo: page };
      },
    },
    {
      name: 'list_leads',
      description:
        'Fetch CRM leads, optionally filtered by status or search query.',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            description: 'Optional lead status filter (e.g., new, contacted, replied, qualified).',
          },
          search: {
            type: 'string',
            description: 'Optional case-insensitive filter by business name, email, or website.',
          },
          limit: {
            type: 'number',
            description: 'Maximum number of leads to return (default 25, max 100).',
          },
        },
      },
      execute: async ({ status, search, limit }) => {
        const leads = await api.getLeads(undefined, undefined, status);
        const q = typeof search === 'string' ? search.trim().toLowerCase() : '';
        const filtered = q
          ? leads.filter(
              (l) =>
                (l.businessName || '').toLowerCase().includes(q) ||
                (l.email || '').toLowerCase().includes(q) ||
                (l.website || '').toLowerCase().includes(q)
            )
          : leads;
        const cap = Math.min(100, Math.max(1, Number(limit) || 25));
        return {
          totalMatched: filtered.length,
          leads: filtered.slice(0, cap).map((l) => ({
            id: l.id,
            businessName: l.businessName,
            email: l.email,
            phone: l.phone,
            website: l.website,
            status: l.status,
            outreachStage: l.outreachStage,
            auditScore: l.auditScore,
          })),
        };
      },
    },
    {
      name: 'get_pipeline_health',
      description:
        'Retrieve current sending health, deliverability metrics, 5-slot sender status, and 24/7 autopilot status.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => {
        const [health, slots, autopilot] = await Promise.all([
          api.getHealth().catch((e) => ({ error: e?.message })),
          api.getSlotsStatus().catch((e) => ({ error: e?.message })),
          api.getAutopilotStatus().catch((e) => ({ error: e?.message })),
        ]);
        return { health, slots, autopilot };
      },
    },
    {
      name: 'get_scraper_presets',
      description:
        'List available GMB scraper niches, continents, countries, and states.',
      inputSchema: {
        type: 'object',
        properties: {
          continentId: {
            type: 'string',
            description: 'Optional continent ID (usa, americas, europe, asia, middle_east, oceania, africa).',
          },
        },
      },
      execute: ({ continentId }) => {
        const countries = continentId
          ? COUNTRIES.filter((c) => c.continent === continentId)
          : COUNTRIES;
        return {
          popularCategories: POPULAR_CATEGORIES,
          continents: CONTINENTS,
          countries: countries.map((c) => ({
            code: c.code,
            name: c.name,
            continent: c.continent,
            stateCount: c.states.length,
            states: c.states.map((s) => s.name),
          })),
        };
      },
    },
    {
      name: 'start_gmb_scrape',
      description:
        'Start a Google Business Profile (GMB) scrape job for given niches and locations. Returns initial leads or a background jobId to poll.',
      inputSchema: {
        type: 'object',
        properties: {
          categories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Business niches/categories (e.g., ["Dentist", "Plumbing"]).',
          },
          locations: {
            type: 'array',
            items: { type: 'string' },
            description: 'Target locations (e.g., ["Austin, Texas, USA", "Dallas, Texas, USA"]).',
          },
          limit: {
            type: 'number',
            description: 'Total lead cap (1 to 300).',
          },
          requireEmail: {
            type: 'boolean',
            description: 'If true, only keep leads where an email was discovered.',
          },
        },
        required: ['categories', 'locations'],
      },
      execute: async ({ categories, locations, limit, requireEmail }) => {
        const cats = Array.isArray(categories) ? categories.map(String) : [];
        const locs = Array.isArray(locations) ? locations.map(String) : [];
        const res = await api.searchGmbLeads({
          category: cats.join(', '),
          categories: cats,
          country: 'USA',
          state: '',
          locations: locs,
          limit: Math.min(300, Math.max(1, Number(limit) || 20)),
          requireWebsite: true,
          requireEmail: Boolean(requireEmail),
        });
        return res;
      },
    },
    {
      name: 'get_gmb_scrape_status',
      description: 'Poll the progress and results of a background GMB scrape job by jobId.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: {
            type: 'string',
            description: 'The jobId returned by start_gmb_scrape.',
          },
        },
        required: ['jobId'],
      },
      execute: async ({ jobId }) => {
        return api.getScrapeJobStatus(String(jobId));
      },
    },
    {
      name: 'import_scraped_leads',
      description: 'Import scraped leads into the Outreach Dashboard CRM database.',
      inputSchema: {
        type: 'object',
        properties: {
          leads: {
            type: 'array',
            items: { type: 'object' },
            description: 'Array of scraped lead objects.',
          },
          batchName: {
            type: 'string',
            description: 'Optional CRM batch name.',
          },
          listId: {
            type: 'string',
            description: 'Optional target list ID.',
          },
        },
        required: ['leads'],
      },
      execute: async ({ leads, batchName, listId }) => {
        const res = await api.importScrapedLeads({
          leads: Array.isArray(leads) ? leads : [],
          batchName: batchName ? String(batchName) : undefined,
          listId: listId ? String(listId) : undefined,
        });
        if (options.refreshStore) {
          await options.refreshStore().catch(() => {});
        }
        return res;
      },
    },
  ];

  // Expose tool metadata for debugging / inspection
  if (typeof window !== 'undefined') {
    (window as unknown as { __WEBMCP_TOOLS__?: string[] }).__WEBMCP_TOOLS__ = tools.map((t) => t.name);
  }

  if (modelContext) {
    for (const tool of tools) {
      try {
        void Promise.resolve(modelContext.registerTool(tool, { signal: controller.signal })).catch((err) => {
          console.warn(`[WebMCP] Failed to register tool "${tool.name}":`, err);
        });
      } catch (err) {
        console.warn(`[WebMCP] Sync error registering tool "${tool.name}":`, err);
      }
    }
    console.info(`[WebMCP] Registered ${tools.length} Chrome WebMCP tools.`);
  }

  return () => {
    controller.abort();
  };
}

#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

// ---------------------------------------------------------------------------
// Field transformers — convert flat MCP params to Twenty's nested API shapes
// ---------------------------------------------------------------------------

function transformPersonData(data) {
  const { firstName, lastName, email, phone, linkedinUrl, ...rest } = data;
  const result = { ...rest };

  // Bug A: name must be nested
  if (firstName !== undefined || lastName !== undefined) {
    result.name = { firstName: firstName ?? "", lastName: lastName ?? "" };
  }

  // Bug B: email must be nested
  if (email !== undefined) {
    result.emails = { primaryEmail: email, additionalEmails: [] };
  }

  // Bug C: phone must be nested
  if (phone !== undefined) {
    result.phones = parsePhone(phone);
  }

  // Bug D: linkedinUrl -> linkedinLink (nested)
  if (linkedinUrl !== undefined) {
    result.linkedinLink = {
      primaryLinkLabel: "",
      primaryLinkUrl: linkedinUrl,
      secondaryLinks: [],
    };
  }

  return result;
}

function parsePhone(phone) {
  const digits = phone.replace(/\D/g, "");
  let primaryPhoneCountryCode = "US";
  let primaryPhoneCallingCode = "+1";
  let primaryPhoneNumber = digits;

  if (digits.length === 11 && digits[0] === "1") {
    primaryPhoneNumber = digits.slice(1);
  } else if (phone.startsWith("+") && digits.length > 11) {
    // Non-US E.164 — take last 10 as number, rest as calling code
    primaryPhoneCallingCode = "+" + digits.slice(0, digits.length - 10);
    primaryPhoneNumber = digits.slice(digits.length - 10);
    primaryPhoneCountryCode = "";
  }

  return {
    primaryPhoneNumber,
    primaryPhoneCountryCode,
    primaryPhoneCallingCode,
    additionalPhones: [],
  };
}

function transformCompanyData(data) {
  const {
    domainName,
    linkedinUrl,
    address,
    addressStreet1,
    addressStreet2,
    addressCity,
    addressState,
    addressPostcode,
    addressCountry,
    annualRecurringRevenue,
    ...rest
  } = data;
  const result = { ...rest };

  // Bug E: domainName must be a link object
  if (domainName !== undefined) {
    const url = domainName.startsWith("http")
      ? domainName
      : `https://${domainName}`;
    result.domainName = {
      primaryLinkLabel: "",
      primaryLinkUrl: url,
      secondaryLinks: [],
    };
  }

  // Bug F: linkedinUrl -> linkedinLink (nested)
  if (linkedinUrl !== undefined) {
    result.linkedinLink = {
      primaryLinkLabel: "",
      primaryLinkUrl: linkedinUrl,
      secondaryLinks: [],
    };
  }

  // Bug G: address must be a structured object
  if (
    addressStreet1 ||
    addressCity ||
    addressState ||
    addressPostcode ||
    addressCountry
  ) {
    // Option A: structured params
    result.address = {
      addressStreet1: addressStreet1 ?? "",
      addressStreet2: addressStreet2 ?? "",
      addressCity: addressCity ?? "",
      addressState: addressState ?? "",
      addressPostcode: addressPostcode ?? "",
      addressCountry: addressCountry ?? "",
      addressLat: null,
      addressLng: null,
    };
  } else if (address !== undefined) {
    // Option B fallback: parse freeform US address string
    result.address = parseAddress(address);
  }

  // annualRecurringRevenue: wrap as money object if provided as plain number
  if (typeof annualRecurringRevenue === "number") {
    result.annualRecurringRevenue = {
      amountMicros: annualRecurringRevenue * 1_000_000,
      currencyCode: "USD",
    };
  } else if (annualRecurringRevenue !== undefined) {
    result.annualRecurringRevenue = annualRecurringRevenue;
  }

  return result;
}

function parseAddress(addressStr) {
  // Handles: "123 Main St, City, ST ZIP" or "123 Main St, City, ST ZIP, Country"
  const parts = addressStr.split(",").map((p) => p.trim());
  let addressStreet1 = "";
  let addressCity = "";
  let addressState = "";
  let addressPostcode = "";
  let addressCountry = "United States";

  if (parts.length >= 3) {
    addressStreet1 = parts[0];
    addressCity = parts[1];
    const stateZip = parts[2].trim().split(/\s+/);
    addressState = stateZip[0] ?? "";
    addressPostcode = stateZip[1] ?? "";
    if (parts[3]) addressCountry = parts[3];
  } else {
    addressStreet1 = addressStr;
  }

  return {
    addressStreet1,
    addressStreet2: "",
    addressCity,
    addressState,
    addressPostcode,
    addressCountry,
    addressLat: null,
    addressLng: null,
  };
}

// Bug H: body -> bodyV2 (for tasks and notes)
function transformBodyData(data) {
  const { body, ...rest } = data;
  const result = { ...rest };
  if (body !== undefined) {
    result.bodyV2 = { blocknote: null, markdown: body };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Search — Twenty's REST list endpoints take a `filter` query-language
// expression, not a free-text `search` param. Map each object type's
// human-facing "search" to an OR-across-fields filter. Confirmed against a
// live workspace 2026-08-13 (see docs/search-and-pagination.md for the
// verification transcript).
// ---------------------------------------------------------------------------

const SEARCHABLE_FIELDS = {
  people: ["name.firstName", "name.lastName", "emails.primaryEmail"],
  companies: ["name", "domainName.primaryLinkUrl"],
  opportunities: ["name"],
  notes: ["title"],
  tasks: ["title"],
};

// Twenty's filter grammar treats `%`, `(`, `)`, and `,` as syntax. Escaping
// isn't supported by the query language itself, so we reject values that
// would otherwise silently mangle the filter (or worse, be interpreted as
// filter syntax) rather than sending a request that means something other
// than what the caller asked for.
const UNSAFE_FILTER_CHARS = /[%(),]/;

function buildSearchFilter(objectType, query) {
  const fields = SEARCHABLE_FIELDS[objectType];
  if (!fields) {
    throw new Error(
      `search is not implemented for object type "${objectType}" (supported: ${Object.keys(
        SEARCHABLE_FIELDS
      ).join(", ")}). Refusing to return an unfiltered page.`
    );
  }
  if (UNSAFE_FILTER_CHARS.test(query)) {
    throw new Error(
      `search query contains one of the characters % ( ) , which Twenty's filter grammar reserves as syntax and cannot escape. Remove them and try again.`
    );
  }
  const clauses = fields.map((f) => `${f}[ilike]:%${query}%`);
  return clauses.length === 1 ? clauses[0] : `or(${clauses.join(",")})`;
}

function appendFilterParam(endpoint, filterExpr) {
  const sep = endpoint.includes("?") ? "&" : "?";
  return `${endpoint}${sep}filter=${encodeURIComponent(filterExpr)}`;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

class TwentyCRMServer {
  constructor() {
    this.server = new Server(
      { name: "twenty-crm", version: "0.2.0" },
      { capabilities: { tools: {} } }
    );

    this.apiKey = process.env.TWENTY_API_KEY;
    this.baseUrl = process.env.TWENTY_BASE_URL || "https://api.twenty.com";

    if (!this.apiKey) {
      throw new Error("TWENTY_API_KEY environment variable is required");
    }

    this.setupToolHandlers();
  }

  async makeRequest(endpoint, method = "GET", data = null) {
    const url = `${this.baseUrl}${endpoint}`;
    const options = {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
    };

    if (data && ["POST", "PUT", "PATCH"].includes(method)) {
      options.body = JSON.stringify(data);
    }

    const response = await fetch(url, options);

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText}`);
    }

    return response.json();
  }

  setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        // ---- People ----
        {
          name: "create_person",
          description: "Create a new person in Twenty CRM",
          inputSchema: {
            type: "object",
            properties: {
              firstName: { type: "string" },
              lastName: { type: "string" },
              email: { type: "string", description: "Primary email address" },
              phone: {
                type: "string",
                description: "Phone number (US 10-digit or E.164)",
              },
              jobTitle: { type: "string" },
              companyId: { type: "string", description: "Company ID to link" },
              linkedinUrl: { type: "string" },
              city: { type: "string" },
              avatarUrl: { type: "string" },
            },
            required: ["firstName", "lastName"],
          },
        },
        {
          name: "get_person",
          description: "Get details of a specific person by ID",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
        {
          name: "update_person",
          description: "Update an existing person's information",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
              firstName: { type: "string" },
              lastName: { type: "string" },
              email: { type: "string" },
              phone: { type: "string" },
              jobTitle: { type: "string" },
              companyId: { type: "string" },
              linkedinUrl: { type: "string" },
              city: { type: "string" },
            },
            required: ["id"],
          },
        },
        {
          name: "list_people",
          description: "List people with optional filtering and pagination",
          inputSchema: {
            type: "object",
            properties: {
              limit: { type: "number", description: "Default: 20" },
              cursor: {
                type: "string",
                description:
                  "Opaque pageInfo.endCursor from a previous response. Fetches the next page. Preferred over offset.",
              },
              offset: {
                type: "number",
                description:
                  "Deprecated: Twenty paginates by cursor, not offset. Supported for compatibility by walking cursors server-side (O(offset) requests) — slow on large tables. Prefer cursor.",
              },
              search: {
                type: "string",
                description:
                  "Matches against first name, last name, or primary email (case-insensitive substring). Cannot contain % ( ) ,",
              },
              companyId: { type: "string" },
            },
          },
        },
        {
          name: "delete_person",
          description: "Delete a person from Twenty CRM",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },

        // ---- Companies ----
        {
          name: "create_company",
          description: "Create a new company in Twenty CRM",
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              domainName: {
                type: "string",
                description: 'Domain, e.g. "breg.com"',
              },
              employees: { type: "number" },
              linkedinUrl: { type: "string" },
              xUrl: { type: "string" },
              annualRecurringRevenue: {
                type: "number",
                description: "Revenue in USD (plain number)",
              },
              idealCustomerProfile: { type: "boolean" },
              // Structured address fields (preferred over freeform address)
              addressStreet1: { type: "string" },
              addressStreet2: { type: "string" },
              addressCity: { type: "string" },
              addressState: { type: "string", description: "2-letter state code" },
              addressPostcode: { type: "string" },
              addressCountry: { type: "string" },
              // Freeform address fallback (parsed automatically)
              address: {
                type: "string",
                description:
                  'Freeform US address. Prefer structured fields above. E.g. "123 Main St, Carlsbad, CA 92008"',
              },
            },
            required: ["name"],
          },
        },
        {
          name: "get_company",
          description: "Get details of a specific company by ID",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
        {
          name: "update_company",
          description: "Update an existing company's information",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              domainName: { type: "string" },
              employees: { type: "number" },
              linkedinUrl: { type: "string" },
              annualRecurringRevenue: { type: "number" },
              addressStreet1: { type: "string" },
              addressStreet2: { type: "string" },
              addressCity: { type: "string" },
              addressState: { type: "string" },
              addressPostcode: { type: "string" },
              addressCountry: { type: "string" },
              address: { type: "string" },
            },
            required: ["id"],
          },
        },
        {
          name: "list_companies",
          description: "List companies with optional filtering and pagination",
          inputSchema: {
            type: "object",
            properties: {
              limit: { type: "number", description: "Default: 20" },
              cursor: {
                type: "string",
                description:
                  "Opaque pageInfo.endCursor from a previous response. Fetches the next page. Preferred over offset.",
              },
              offset: {
                type: "number",
                description:
                  "Deprecated: Twenty paginates by cursor, not offset. Supported for compatibility by walking cursors server-side (O(offset) requests) — slow on large tables. Prefer cursor.",
              },
              search: {
                type: "string",
                description:
                  "Matches against company name or domain (case-insensitive substring). Cannot contain % ( ) ,",
              },
            },
          },
        },
        {
          name: "delete_company",
          description: "Delete a company from Twenty CRM",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },

        // ---- Notes ----
        {
          name: "create_note",
          description:
            "Create a new note in Twenty CRM. Pass personIds/companyIds/opportunityIds to attach it to records so it shows up on their timeline — an unattached note is otherwise invisible outside a direct note lookup.",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string" },
              body: { type: "string", description: "Note content (markdown)" },
              position: { type: "number" },
              personIds: {
                type: "array",
                items: { type: "string" },
                description: "Person IDs to attach this note to",
              },
              companyIds: {
                type: "array",
                items: { type: "string" },
                description: "Company IDs to attach this note to",
              },
              opportunityIds: {
                type: "array",
                items: { type: "string" },
                description: "Opportunity IDs to attach this note to",
              },
            },
            required: ["title", "body"],
          },
        },
        {
          name: "get_note",
          description: "Get details of a specific note by ID",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
        {
          name: "list_notes",
          description: "List notes with optional filtering and pagination",
          inputSchema: {
            type: "object",
            properties: {
              limit: { type: "number", description: "Default: 20" },
              cursor: {
                type: "string",
                description:
                  "Opaque pageInfo.endCursor from a previous response. Fetches the next page. Preferred over offset.",
              },
              offset: {
                type: "number",
                description:
                  "Deprecated: Twenty paginates by cursor, not offset. Supported for compatibility by walking cursors server-side (O(offset) requests) — slow on large tables. Prefer cursor.",
              },
              search: {
                type: "string",
                description:
                  "Matches against note title (case-insensitive substring). Cannot contain % ( ) ,",
              },
            },
          },
        },
        {
          name: "update_note",
          description:
            "Update an existing note. personIds/companyIds/opportunityIds ADD new attachments; they do not replace existing ones (there's no detach in this tool — delete the specific noteTarget via the Twenty UI/API for that).",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              body: { type: "string" },
              position: { type: "number" },
              personIds: { type: "array", items: { type: "string" } },
              companyIds: { type: "array", items: { type: "string" } },
              opportunityIds: { type: "array", items: { type: "string" } },
            },
            required: ["id"],
          },
        },
        {
          name: "delete_note",
          description: "Delete a note from Twenty CRM",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },

        // ---- Tasks ----
        {
          name: "create_task",
          description:
            "Create a new task in Twenty CRM. Pass personIds/companyIds/opportunityIds to attach it to records so it shows up on their timeline — an unattached task is otherwise invisible outside a direct task lookup.",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string" },
              body: {
                type: "string",
                description: "Task description (markdown)",
              },
              dueAt: { type: "string", description: "ISO 8601 due date" },
              status: {
                type: "string",
                enum: ["TODO", "IN_PROGRESS", "DONE"],
              },
              assigneeId: { type: "string" },
              position: { type: "number" },
              personIds: {
                type: "array",
                items: { type: "string" },
                description: "Person IDs to attach this task to",
              },
              companyIds: {
                type: "array",
                items: { type: "string" },
                description: "Company IDs to attach this task to",
              },
              opportunityIds: {
                type: "array",
                items: { type: "string" },
                description: "Opportunity IDs to attach this task to",
              },
            },
            required: ["title"],
          },
        },
        {
          name: "get_task",
          description: "Get details of a specific task by ID",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
        {
          name: "list_tasks",
          description: "List tasks with optional filtering and pagination",
          inputSchema: {
            type: "object",
            properties: {
              limit: { type: "number", description: "Default: 20" },
              cursor: {
                type: "string",
                description:
                  "Opaque pageInfo.endCursor from a previous response. Fetches the next page. Preferred over offset.",
              },
              offset: {
                type: "number",
                description:
                  "Deprecated: Twenty paginates by cursor, not offset. Supported for compatibility by walking cursors server-side (O(offset) requests) — slow on large tables. Prefer cursor.",
              },
              search: {
                type: "string",
                description:
                  "Matches against task title (case-insensitive substring). Cannot contain % ( ) ,",
              },
              status: { type: "string", enum: ["TODO", "IN_PROGRESS", "DONE"] },
              assigneeId: { type: "string" },
            },
          },
        },
        {
          name: "update_task",
          description:
            "Update an existing task. personIds/companyIds/opportunityIds ADD new attachments; they do not replace existing ones (there's no detach in this tool — delete the specific taskTarget via the Twenty UI/API for that).",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              body: { type: "string" },
              dueAt: { type: "string" },
              status: { type: "string", enum: ["TODO", "IN_PROGRESS", "DONE"] },
              assigneeId: { type: "string" },
              personIds: { type: "array", items: { type: "string" } },
              companyIds: { type: "array", items: { type: "string" } },
              opportunityIds: { type: "array", items: { type: "string" } },
            },
            required: ["id"],
          },
        },
        {
          name: "delete_task",
          description: "Delete a task from Twenty CRM",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },

        // ---- Metadata ----
        {
          name: "get_metadata_objects",
          description: "Get all object types and their metadata",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "get_object_metadata",
          description: "Get metadata for a specific object type",
          inputSchema: {
            type: "object",
            properties: {
              objectName: {
                type: "string",
                description: 'e.g. "people", "companies"',
              },
            },
            required: ["objectName"],
          },
        },

        // ---- Search ----
        {
          name: "search_records",
          description:
            "Search across multiple object types. Supported objectTypes: people, companies, opportunities, notes, tasks — any other type returns an explicit error instead of an unfiltered page. Query cannot contain % ( ) ,",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
              objectTypes: {
                type: "array",
                items: { type: "string" },
                description: 'Default: ["people","companies"]',
              },
              limit: { type: "number" },
            },
            required: ["query"],
          },
        },
      ],
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      try {
        switch (name) {
          case "create_person":      return await this.createPerson(args);
          case "get_person":         return await this.getPerson(args.id);
          case "update_person":      return await this.updatePerson(args);
          case "list_people":        return await this.listPeople(args);
          case "delete_person":      return await this.deletePerson(args.id);

          case "create_company":     return await this.createCompany(args);
          case "get_company":        return await this.getCompany(args.id);
          case "update_company":     return await this.updateCompany(args);
          case "list_companies":     return await this.listCompanies(args);
          case "delete_company":     return await this.deleteCompany(args.id);

          case "create_note":        return await this.createNote(args);
          case "get_note":           return await this.getNote(args.id);
          case "list_notes":         return await this.listNotes(args);
          case "update_note":        return await this.updateNote(args);
          case "delete_note":        return await this.deleteNote(args.id);

          case "create_task":        return await this.createTask(args);
          case "get_task":           return await this.getTask(args.id);
          case "list_tasks":         return await this.listTasks(args);
          case "update_task":        return await this.updateTask(args);
          case "delete_task":        return await this.deleteTask(args.id);

          case "get_metadata_objects":  return await this.getMetadataObjects();
          case "get_object_metadata":   return await this.getObjectMetadata(args.objectName);

          case "search_records":     return await this.searchRecords(args);

          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        return { content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    });
  }

  // ---- People ----

  async createPerson(data) {
    const payload = transformPersonData(data);
    const result = await this.makeRequest("/rest/people", "POST", payload);
    return ok(`Created person: ${JSON.stringify(result, null, 2)}`);
  }

  async getPerson(id) {
    const result = await this.makeRequest(`/rest/people/${id}`);
    return ok(`Person details: ${JSON.stringify(result, null, 2)}`);
  }

  async updatePerson(data) {
    const { id, ...rest } = data;
    const payload = transformPersonData(rest);
    const result = await this.makeRequest(`/rest/people/${id}`, "PUT", payload);
    return ok(`Updated person: ${JSON.stringify(result, null, 2)}`);
  }

  // ---- Pagination / search helpers ----
  //
  // Twenty's REST list endpoints paginate by opaque cursor
  // (pageInfo.endCursor -> ?starting_after=<cursor>), not numeric offset, and
  // filter via a `filter=field[op]:value` query language, not `search=`.
  // These helpers are the single place that maps our flat
  // {limit, cursor, offset, search} tool params onto that reality — see the
  // comment above SEARCHABLE_FIELDS for how `search` becomes a real filter.

  buildListEndpoint(objectPlural, { limit, search, extraParams = {}, cursor }) {
    let endpoint = `/rest/${objectPlural}?limit=${limit}`;
    for (const [key, value] of Object.entries(extraParams)) {
      if (value !== undefined && value !== null) {
        endpoint += `&${key}=${encodeURIComponent(value)}`;
      }
    }
    if (search) {
      endpoint = appendFilterParam(endpoint, buildSearchFilter(objectPlural, search));
    }
    if (cursor) {
      endpoint += `&starting_after=${encodeURIComponent(cursor)}`;
    }
    return endpoint;
  }

  // offset has no server-side equivalent, so we walk cursor pages to skip
  // that many records. This is O(offset / limit) requests — correct, but
  // slow on large tables. Returns the cursor to resume from, or undefined
  // if the table ran out before `offset` was reached.
  async walkToOffset(objectPlural, offset, { limit, search, extraParams }) {
    let walkCursor;
    let remaining = offset;
    while (remaining > 0) {
      const step = Math.min(remaining, limit);
      const endpoint = this.buildListEndpoint(objectPlural, {
        limit: step,
        search,
        extraParams,
        cursor: walkCursor,
      });
      const page = await this.makeRequest(endpoint);
      if (!page.pageInfo?.hasNextPage) return undefined; // table shorter than offset
      walkCursor = page.pageInfo.endCursor;
      remaining -= step;
    }
    return walkCursor;
  }

  async paginatedList(objectPlural, params = {}, extraParams = {}) {
    const { limit = 20, cursor, offset, search } = params;
    const resolvedCursor =
      cursor ??
      (offset ? await this.walkToOffset(objectPlural, offset, { limit, search, extraParams }) : undefined);
    const endpoint = this.buildListEndpoint(objectPlural, {
      limit,
      search,
      extraParams,
      cursor: resolvedCursor,
    });
    return this.makeRequest(endpoint);
  }

  async listPeople(params = {}) {
    const { companyId } = params;
    const result = await this.paginatedList("people", params, { companyId });
    return ok(`People list: ${JSON.stringify(result, null, 2)}`);
  }

  async deletePerson(id) {
    await this.makeRequest(`/rest/people/${id}`, "DELETE");
    return ok(`Deleted person ${id}`);
  }

  // ---- Companies ----

  async createCompany(data) {
    const payload = transformCompanyData(data);
    const result = await this.makeRequest("/rest/companies", "POST", payload);
    return ok(`Created company: ${JSON.stringify(result, null, 2)}`);
  }

  async getCompany(id) {
    const result = await this.makeRequest(`/rest/companies/${id}`);
    return ok(`Company details: ${JSON.stringify(result, null, 2)}`);
  }

  async updateCompany(data) {
    const { id, ...rest } = data;
    const payload = transformCompanyData(rest);
    const result = await this.makeRequest(
      `/rest/companies/${id}`,
      "PUT",
      payload
    );
    return ok(`Updated company: ${JSON.stringify(result, null, 2)}`);
  }

  async listCompanies(params = {}) {
    const result = await this.paginatedList("companies", params);
    return ok(`Companies list: ${JSON.stringify(result, null, 2)}`);
  }

  async deleteCompany(id) {
    await this.makeRequest(`/rest/companies/${id}`, "DELETE");
    return ok(`Deleted company ${id}`);
  }

  // ---- Note / task attachment (noteTargets, taskTargets) ----
  //
  // Twenty's own note/task timeline UI reads noteTarget/taskTarget join
  // rows, not a field on the note/task itself. Confirmed live 2026-08-13:
  // POST /rest/noteTargets {noteId, targetPersonId} and the taskTargets
  // equivalent both work; field names are targetPersonId/targetCompanyId/
  // targetOpportunityId (see defect 4 in twenty-crm-mcp-issues.md).

  async attachTargets(targetPlural, idField, recordId, { personIds, companyIds, opportunityIds }) {
    const targetFieldRows = [
      ...(personIds ?? []).map((id) => ({ targetPersonId: id })),
      ...(companyIds ?? []).map((id) => ({ targetCompanyId: id })),
      ...(opportunityIds ?? []).map((id) => ({ targetOpportunityId: id })),
    ];
    const created = [];
    for (const targetFields of targetFieldRows) {
      created.push(
        await this.makeRequest(`/rest/${targetPlural}`, "POST", {
          [idField]: recordId,
          ...targetFields,
        })
      );
    }
    return created;
  }

  hasTargets({ personIds, companyIds, opportunityIds }) {
    return Boolean(personIds?.length || companyIds?.length || opportunityIds?.length);
  }

  // ---- Notes ----

  async createNote(data) {
    const { personIds, companyIds, opportunityIds, ...rest } = data;
    const payload = transformBodyData(rest);
    const note = await this.makeRequest("/rest/notes", "POST", payload);
    let targets = [];
    if (this.hasTargets({ personIds, companyIds, opportunityIds })) {
      const noteId = note?.data?.createNote?.id;
      try {
        targets = await this.attachTargets("noteTargets", "noteId", noteId, {
          personIds,
          companyIds,
          opportunityIds,
        });
      } catch (error) {
        // Partial failure would otherwise leave a note that exists but is
        // only half-attached (or not attached at all) while the caller
        // believes create_note succeeded with all targets — roll it back
        // rather than orphan it. See defect 4.
        await this.makeRequest(`/rest/notes/${noteId}`, "DELETE").catch(() => {});
        throw new Error(`Note created but failed to attach targets, rolled back the note: ${error.message}`);
      }
    }
    return ok(`Created note: ${JSON.stringify({ note, targets }, null, 2)}`);
  }

  async getNote(id) {
    const result = await this.makeRequest(`/rest/notes/${id}`);
    return ok(`Note details: ${JSON.stringify(result, null, 2)}`);
  }

  async listNotes(params = {}) {
    const result = await this.paginatedList("notes", params);
    return ok(`Notes list: ${JSON.stringify(result, null, 2)}`);
  }

  async updateNote(data) {
    const { id, personIds, companyIds, opportunityIds, ...rest } = data;
    const payload = transformBodyData(rest);
    const result = await this.makeRequest(`/rest/notes/${id}`, "PUT", payload);
    let targets = [];
    if (this.hasTargets({ personIds, companyIds, opportunityIds })) {
      // The note update already happened; a target failure here is
      // reported, not rolled back, since the note itself was a valid edit.
      targets = await this.attachTargets("noteTargets", "noteId", id, {
        personIds,
        companyIds,
        opportunityIds,
      });
    }
    return ok(`Updated note: ${JSON.stringify({ note: result, addedTargets: targets }, null, 2)}`);
  }

  async deleteNote(id) {
    await this.makeRequest(`/rest/notes/${id}`, "DELETE");
    return ok(`Deleted note ${id}`);
  }

  // ---- Tasks ----

  async createTask(data) {
    const { personIds, companyIds, opportunityIds, ...rest } = data;
    const payload = transformBodyData(rest);
    const task = await this.makeRequest("/rest/tasks", "POST", payload);
    let targets = [];
    if (this.hasTargets({ personIds, companyIds, opportunityIds })) {
      const taskId = task?.data?.createTask?.id;
      try {
        targets = await this.attachTargets("taskTargets", "taskId", taskId, {
          personIds,
          companyIds,
          opportunityIds,
        });
      } catch (error) {
        await this.makeRequest(`/rest/tasks/${taskId}`, "DELETE").catch(() => {});
        throw new Error(`Task created but failed to attach targets, rolled back the task: ${error.message}`);
      }
    }
    return ok(`Created task: ${JSON.stringify({ task, targets }, null, 2)}`);
  }

  async getTask(id) {
    const result = await this.makeRequest(`/rest/tasks/${id}`);
    return ok(`Task details: ${JSON.stringify(result, null, 2)}`);
  }

  async listTasks(params = {}) {
    const { status, assigneeId } = params;
    const result = await this.paginatedList("tasks", params, { status, assigneeId });
    return ok(`Tasks list: ${JSON.stringify(result, null, 2)}`);
  }

  async updateTask(data) {
    const { id, personIds, companyIds, opportunityIds, ...rest } = data;
    const payload = transformBodyData(rest);
    const result = await this.makeRequest(`/rest/tasks/${id}`, "PUT", payload);
    let targets = [];
    if (this.hasTargets({ personIds, companyIds, opportunityIds })) {
      targets = await this.attachTargets("taskTargets", "taskId", id, {
        personIds,
        companyIds,
        opportunityIds,
      });
    }
    return ok(`Updated task: ${JSON.stringify({ task: result, addedTargets: targets }, null, 2)}`);
  }

  async deleteTask(id) {
    await this.makeRequest(`/rest/tasks/${id}`, "DELETE");
    return ok(`Deleted task ${id}`);
  }

  // ---- Metadata ----

  async getMetadataObjects() {
    const result = await this.makeRequest("/rest/metadata/objects");
    return ok(`Metadata objects: ${JSON.stringify(result, null, 2)}`);
  }

  async getObjectMetadata(objectName) {
    // /rest/metadata/objects/{id} expects a metadata record UUID, not a name
    // — passing "people" throws "Validation failed (uuid is expected)"
    // despite the tool schema documenting name-style input. The list
    // endpoint's own `filter` param is silently ignored here too (this
    // metadata API doesn't share the core REST filter grammar), so we fetch
    // everything and match client-side instead of trusting either.
    const all = await this.makeRequest("/rest/metadata/objects");
    const match = (all.data ?? []).find(
      (o) => o.nameSingular === objectName || o.namePlural === objectName
    );
    if (!match) {
      throw new Error(
        `No object named "${objectName}" (checked nameSingular/namePlural against ${
          (all.data ?? []).length
        } objects)`
      );
    }
    return ok(`Metadata for ${objectName}: ${JSON.stringify(match, null, 2)}`);
  }

  // ---- Search ----

  async searchRecords(params) {
    const { query, objectTypes = ["people", "companies"], limit = 10 } = params;
    const results = {};
    for (const objectType of objectTypes) {
      try {
        const endpoint = this.buildListEndpoint(objectType, { limit, search: query });
        results[objectType] = await this.makeRequest(endpoint);
      } catch (error) {
        // buildListEndpoint throws for unsupported object types / unsafe
        // query characters, and makeRequest throws on HTTP failure. Either
        // way, surface it per-type rather than silently omitting results —
        // an unsupported type must not read the same as "zero matches".
        results[objectType] = { error: error.message };
      }
    }
    return ok(`Search results for "${query}": ${JSON.stringify(results, null, 2)}`);
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error("Twenty CRM MCP server running on stdio");
  }
}

// Tiny helper for consistent response shape
function ok(text) {
  return { content: [{ type: "text", text }] };
}

const server = new TwentyCRMServer();
server.run().catch(console.error);

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { registerHaloTools, type HaloToolDeps } from "../src/webmcp/tools";
import {
    EXECUTION_ABORTED,
    QUERY_CANCELLED_MESSAGE,
    useEditorStore,
} from "../src/components/Editor/store/editorStore";
import { useExplorerStore } from "../src/stores/explorerStore";
import type { QueryResult } from "../src/services/api/types";
import type { QueryRecord } from "../src/hooks/useIndexedDB";

interface FakeModelContext {
    tools: Map<string, WebMCPTool>;
    registerTool: (tool: WebMCPTool) => Promise<undefined>;
}

function makeModelContext(): FakeModelContext {
    const tools = new Map<string, WebMCPTool>();
    return {
        tools,
        registerTool: (tool: WebMCPTool) => {
            tools.set(tool.name, tool);
            return Promise.resolve(undefined);
        },
    };
}

interface Harness {
    call: (
        name: string,
        input?: Record<string, unknown>,
        signal?: AbortSignal
    ) => Promise<unknown>;
    executeQueryApi: Mock<HaloToolDeps["executeQueryApi"]>;
    historyLimits: (number | undefined)[];
    reportCalls: { sql: string; name: string; description?: string }[];
}

function queryResult(count = 1): QueryResult {
    return {
        columns: [
            { id: 1, name: "n", data_type: "int", data_type_group: "number" },
        ],
        rows: Array.from({ length: count }, (_, i) => ({ n: String(i + 1) })),
        rowCount: count,
        executionTime: 5,
    };
}

// The executor can settle after Stop, even if its signal was aborted.
function deferQuery(h: Harness) {
    const result = Promise.withResolvers<QueryResult>();
    let signal: AbortSignal | undefined;
    h.executeQueryApi.mockImplementationOnce((_sql, requestSignal) => {
        signal = requestSignal;
        return result.promise;
    });
    return {
        ...result,
        get signal() {
            return signal;
        },
    };
}

async function setup(): Promise<Harness> {
    const modelContext = makeModelContext();
    vi.stubGlobal("document", { modelContext });
    const executeQueryApi = vi.fn<HaloToolDeps["executeQueryApi"]>(async () =>
        queryResult()
    );
    const historyLimits: (number | undefined)[] = [];
    const reportCalls: {
        sql: string;
        name: string;
        description?: string;
    }[] = [];
    await registerHaloTools({
        executeQueryApi,
        getRecentQueries: (limit?: number) => {
            historyLimits.push(limit);
            const record: QueryRecord = {
                id: "h1",
                title: "past query",
                sql: "SELECT 1",
                timestamp: 1700000000000,
                lastModified: 1700000000000,
                isPinned: false,
                isFavorite: false,
                tags: [],
                rowCount: 1,
            };
            return Promise.resolve([record]);
        },
        createReport: (report) => {
            reportCalls.push(report);
            return Promise.resolve({ id: "99" });
        },
    });
    return {
        call: async (name, input = {}, signal) => {
            const tool = modelContext.tools.get(name);
            if (!tool) throw new Error(`tool not registered: ${name}`);
            return tool.execute(input, {
                signal: signal ?? new AbortController().signal,
            });
        },
        executeQueryApi,
        historyLimits,
        reportCalls,
    };
}

describe("registerHaloTools", () => {
    afterEach(() => {
        const store = useEditorStore.getState();
        for (const tab of store.tabs) store.cancelQuery(tab.id);
        useEditorStore.setState(useEditorStore.getInitialState(), true);
        vi.unstubAllGlobals();
    });

    it("registers the Halo tool set", async () => {
        const modelContext = makeModelContext();
        vi.stubGlobal("document", { modelContext });
        const names = await registerHaloTools({
            executeQueryApi: () => Promise.reject(new Error("unused")),
            getRecentQueries: () => Promise.resolve([]),
            createReport: () => Promise.resolve({ id: "x" }),
        });
        expect(names).toEqual([
            "halo.list_tables",
            "halo.get_active_sql",
            "halo.set_sql",
            "halo.execute_query",
            "halo.cancel_query",
            "halo.get_results",
            "halo.get_variables",
            "halo.set_variables",
            "halo.get_history",
            "halo.save_report",
        ]);
        for (const tool of modelContext.tools.values()) {
            expect(tool.description.length).toBeGreaterThan(10);
            expect(tool.inputSchema).toMatchObject({ type: "object" });
        }
    });

    it("no-ops without a model context and registers once per context", async () => {
        vi.stubGlobal("document", {});
        const deps = {
            executeQueryApi: () => Promise.reject(new Error("unused")),
            getRecentQueries: () => Promise.resolve([]),
            createReport: () => Promise.resolve({ id: "x" }),
        };
        expect(await registerHaloTools(deps)).toEqual([]);

        const modelContext = makeModelContext();
        vi.stubGlobal("document", { modelContext });
        expect(await registerHaloTools(deps)).toHaveLength(10);
        expect(await registerHaloTools(deps)).toEqual([]);
    });

    it("lists tables with an optional name filter", async () => {
        useExplorerStore.getState().setTables([
            {
                name: "tickets",
                columns: [
                    {
                        id: 1,
                        name: "id",
                        data_type: "int",
                        data_type_group: "number",
                    },
                ],
            },
            {
                name: "agents",
                columns: [
                    {
                        id: 2,
                        name: "name",
                        data_type: "text",
                        data_type_group: "text",
                    },
                ],
            },
        ]);
        const h = await setup();
        const all = (await h.call("halo.list_tables")) as {
            tables: { name: string }[];
        };
        expect(all.tables.map((t) => t.name)).toEqual(["tickets", "agents"]);
        const one = (await h.call("halo.list_tables", {
            name: "TICKETS",
        })) as { tables: { name: string }[] };
        expect(one.tables.map((t) => t.name)).toEqual(["tickets"]);
        useExplorerStore.getState().setTables([]);
    });

    it("reads and writes the active tab SQL", async () => {
        const h = await setup();
        await h.call("halo.set_sql", { sql: "SELECT 42" });
        expect(await h.call("halo.get_active_sql")).toMatchObject({
            tab_id: "console",
            sql: "SELECT 42",
        });
        await expect(h.call("halo.set_sql", { sql: 42 })).rejects.toThrow(
            "expected a string"
        );
    });

    it("executes the active query and caps returned rows", async () => {
        const h = await setup();
        await h.call("halo.set_sql", {
            sql: "SELECT $agentid, $siteid, $clientid",
        });
        await h.call("halo.set_variables", { variables: { $agentid: "42" } });
        h.executeQueryApi.mockResolvedValueOnce(queryResult(201));
        const outcome = await h.call("halo.execute_query", { max_rows: 500 });
        expect(outcome).toMatchObject({
            status: "ok",
            tab_id: "console",
            row_count: 201,
            rows: queryResult(200).rows,
            truncated: true,
        });
        expect(h.executeQueryApi).toHaveBeenCalledWith(
            "SELECT 42, $siteid, $clientid",
            expect.any(AbortSignal)
        );
        const tab = useEditorStore.getState().getActiveTab();
        expect(tab?.queryResult?.rows).toHaveLength(201);
    });

    it("reports an already-running query instead of stacking", async () => {
        const h = await setup();
        const first = deferQuery(h);
        const pending = h.call("halo.execute_query");
        expect(await h.call("halo.execute_query")).toMatchObject({
            status: "already_running",
        });
        expect(h.executeQueryApi).toHaveBeenCalledTimes(1);
        first.resolve(queryResult());
        expect(await pending).toMatchObject({ status: "ok" });
    });

    it("protects a new run from a stopped run's late abort and result", async () => {
        const h = await setup();
        const first = deferQuery(h);
        const second = deferQuery(h);
        const agent = new AbortController();
        const pendingA = h.call("halo.execute_query", {}, agent.signal);
        const store = useEditorStore.getState();
        store.cancelQuery("console"); // Stop before the executor settles.
        expect(first.signal?.aborted).toBe(true);
        const pendingB = h.call("halo.execute_query");

        agent.abort();
        expect(second.signal?.aborted).toBe(false);
        expect(store.getActiveTab()).toMatchObject({
            isExecuting: true,
            queryError: null,
        });
        second.resolve(queryResult(2));
        expect(await pendingB).toMatchObject({ status: "ok", row_count: 2 });
        first.resolve(queryResult());
        expect(await pendingA).toMatchObject({ status: "aborted" });
        expect(store.getActiveTab()?.queryResult).toEqual(queryResult(2));
    });

    it("releases the signal before WebMCP resumes", async () => {
        const h = await setup();
        const first = deferQuery(h);
        const second = deferQuery(h);
        const agent = new AbortController();
        const pendingA = h.call("halo.execute_query", {}, agent.signal);
        first.resolve(queryResult());
        // Resume after the store processes this response, before WebMCP.
        await first.promise;
        const store = useEditorStore.getState();
        expect(store.getActiveTab()?.isExecuting).toBe(false);
        const pendingB = store.executeQuery("console", h.executeQueryApi);
        agent.abort();
        expect(second.signal?.aborted).toBe(false);
        second.resolve(queryResult(2));
        expect(await pendingB).toEqual(queryResult(2));
        expect(await pendingA).toMatchObject({ status: "ok" });
    });

    it("preserves results without executing a pre-aborted call", async () => {
        const h = await setup();
        const store = useEditorStore.getState();
        store.updateTab("console", { queryResult: queryResult(2) });
        const before = store.getActiveTab();
        const outcome = await h.call(
            "halo.execute_query",
            {},
            AbortSignal.abort()
        );
        expect(outcome).toEqual({
            status: "aborted",
            tab_id: "console",
        });
        expect(h.executeQueryApi).not.toHaveBeenCalled();
        expect(store.getActiveTab()).toBe(before);
    });

    it("ignores a pre-aborted replacement of a running query", async () => {
        const h = await setup();
        const first = deferQuery(h);
        const pending = h.call("halo.execute_query");
        const store = useEditorStore.getState();
        const outcome = await store.executeQuery(
            "console",
            h.executeQueryApi,
            AbortSignal.abort()
        );
        expect(outcome).toBe(EXECUTION_ABORTED);
        expect(h.executeQueryApi).toHaveBeenCalledTimes(1);
        expect(first.signal?.aborted).toBe(false);
        first.resolve(queryResult());
        expect(await pending).toMatchObject({ status: "ok" });
    });

    it("keeps Stop working after a prior run rejects late", async () => {
        const h = await setup();
        const first = deferQuery(h);
        const second = deferQuery(h);
        const agent = new AbortController();
        const pendingA = h.call("halo.execute_query", {}, agent.signal);
        agent.abort();
        expect(first.signal?.aborted).toBe(true);
        const store = useEditorStore.getState();
        expect(store.getActiveTab()).toMatchObject({
            isExecuting: false,
            queryError: QUERY_CANCELLED_MESSAGE,
        });
        const pendingB = store.executeQuery("console", h.executeQueryApi);
        first.reject(new Error("late failure"));
        expect(await pendingA).toMatchObject({ status: "aborted" });
        expect(store.getActiveTab()?.isExecuting).toBe(true);
        await h.call("halo.cancel_query");
        expect(second.signal?.aborted).toBe(true);
        second.resolve(queryResult());
        expect(await pendingB).toBe(EXECUTION_ABORTED);
    });

    it("keeps a new run started inside an abort handler", async () => {
        const h = await setup();
        const store = useEditorStore.getState();
        const first = deferQuery(h);
        const second = deferQuery(h);
        const pendingA = h.call("halo.execute_query");
        let pendingB: ReturnType<typeof store.executeQuery> | undefined;
        first.signal?.addEventListener("abort", () => {
            pendingB = store.executeQuery("console", h.executeQueryApi);
        });
        store.cancelQuery("console");
        expect(store.getActiveTab()?.isExecuting).toBe(true);
        store.cancelQuery("console");
        expect(second.signal?.aborted).toBe(true);
        first.resolve(queryResult());
        second.resolve(queryResult());
        expect(await pendingA).toMatchObject({ status: "aborted" });
        expect(await pendingB).toBe(EXECUTION_ABORTED);
    });

    it("clears busy state if a replacement aborts on startup", async () => {
        const h = await setup();
        const store = useEditorStore.getState();
        const first = deferQuery(h);
        const pendingA = h.call("halo.execute_query");
        const agent = new AbortController();
        first.signal?.addEventListener("abort", () => agent.abort());
        const pendingB = store.executeQuery(
            "console",
            h.executeQueryApi,
            agent.signal
        );
        first.resolve(queryResult());
        expect(await pendingA).toMatchObject({ status: "aborted" });
        expect(await pendingB).toBe(EXECUTION_ABORTED);
        expect(h.executeQueryApi).toHaveBeenCalledTimes(1);
        expect(store.getActiveTab()).toMatchObject({
            isExecuting: false,
            queryError: QUERY_CANCELLED_MESSAGE,
        });
    });

    it("reports executor and SQL errors as failures", async () => {
        const h = await setup();
        h.executeQueryApi.mockRejectedValueOnce(new Error("offline"));
        expect(await h.call("halo.execute_query")).toMatchObject({
            status: "failed",
            error: "offline",
        });
        expect(await h.call("halo.get_results")).toEqual({
            executed: false,
            error: "offline",
        });
        h.executeQueryApi.mockResolvedValueOnce({
            ...queryResult(0),
            hasError: true,
            error: "invalid column",
        });
        expect(await h.call("halo.execute_query")).toMatchObject({
            status: "failed",
            error: "invalid column",
        });
    });

    it("reads results with row caps and reports failures", async () => {
        const h = await setup();
        expect(await h.call("halo.get_results")).toMatchObject({
            executed: false,
        });
        useEditorStore.getState().updateTab("console", {
            queryResult: queryResult(60),
            queryError: null,
        });
        const capped = (await h.call("halo.get_results")) as Record<
            string,
            unknown
        >;
        expect(capped).toMatchObject({
            executed: true,
            row_count: 60,
            truncated: true,
        });
        expect((capped.rows as unknown[]).length).toBe(50);
        await expect(h.call("halo.get_results", { max_rows: 0 })).rejects.toThrow(
            "positive integer"
        );
    });

    it("merges variable overrides", async () => {
        const h = await setup();
        const merged = (await h.call("halo.set_variables", {
            variables: { $agentid: "42", "@startdate": "2025-01-01" },
        })) as Record<string, string>;
        expect(merged.$agentid).toBe("42");
        expect(merged["@startdate"]).toBe("2025-01-01");
        expect(merged.$siteid).toBe("");
        expect(await h.call("halo.get_variables")).toMatchObject({
            $agentid: "42",
        });
        await expect(
            h.call("halo.set_variables", { variables: ["nope"] })
        ).rejects.toThrow("expected an object");
    });

    it("reads history with a clamped limit", async () => {
        const h = await setup();
        const records = (await h.call("halo.get_history", {
            limit: 5,
        })) as Record<string, unknown>[];
        expect(h.historyLimits).toEqual([5]);
        expect(records).toMatchObject([
            { id: "h1", title: "past query", sql: "SELECT 1" },
        ]);
        await h.call("halo.get_history", { limit: 500 });
        expect(h.historyLimits[1]).toBe(100);
    });

    it("saves reports defaulting to the active SQL", async () => {
        useEditorStore
            .getState()
            .updateTabContent("console", "SELECT * FROM tickets");
        const h = await setup();
        expect(
            await h.call("halo.save_report", { name: " Open tickets " })
        ).toEqual({ id: "99", name: "Open tickets" });
        expect(h.reportCalls).toEqual([
            {
                sql: "SELECT * FROM tickets",
                name: "Open tickets",
                description: undefined,
            },
        ]);
        await expect(
            h.call("halo.save_report", { name: "  " })
        ).rejects.toThrow("must not be empty");
        await h.call("halo.set_sql", { sql: "" });
        await expect(
            h.call("halo.save_report", { name: "Empty" })
        ).rejects.toThrow("empty SQL");
    });

    it("routes agent abort and explicit Stop across tab switches", async () => {
        const h = await setup();
        const first = deferQuery(h);
        const second = deferQuery(h);
        const agent = new AbortController();
        const pendingA = h.call("halo.execute_query", {}, agent.signal);
        useEditorStore.getState().addTab("Second query", "SELECT 2");
        const tabId = useEditorStore.getState().activeTabId;
        const pendingB = h.call("halo.execute_query");
        agent.abort();
        expect(first.signal?.aborted).toBe(true);
        expect(second.signal?.aborted).toBe(false);
        expect(await h.call("halo.cancel_query")).toEqual({
            tab_id: tabId,
            cancelled: true,
        });
        expect(second.signal?.aborted).toBe(true);
        first.resolve(queryResult());
        second.resolve(queryResult(2));
        expect(await pendingA).toEqual({
            status: "aborted",
            tab_id: "console",
        });
        expect(await pendingB).toEqual({ status: "aborted", tab_id: tabId });
    });
});

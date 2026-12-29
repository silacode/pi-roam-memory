import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readdirSync } from "node:fs";
import {
  BACKGROUND_CONTEXT as ctx,
  PI_WORKSPACE,
  ThingsList,
  idOf,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import {
  owner,
  person,
  TEST_MODEL_PROVIDER,
  testServer,
  testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { Memory, MemoryV1 } from "../contract.ts";

import { Workspace, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { signIn } from "./fixture.ts";
import { piProviders } from "../providers.ts";
import { transport } from "../src/transport.ts";

test(
  "Pi fixture runs worker hooks and writes only eligible turns in a temporary vault",
  { timeout: 60000 },
  async () => {
    const root = process.cwd();
    const s = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
    try {
      const principal = await owner(s, ctx);
      const settings = await s.host.root(
        async (c) => {
          const rows = await c.get(ThingsList, { workspace: PI_WORKSPACE, kind: Memory.name, from: "" });
          const row = (await until(rows.list, (r) => r.rows.length > 0, c)).rows[0];
          assert.ok(row);
          const ref = await c.get(MemoryV1.contract, {
            workspace: PI_WORKSPACE,
            thing: idOf(MemoryV1, row)!,
          });
          const admin = withTicks(ref, "manage")!;
          const data = await admin.control(
            {
              action: "save",
              value: JSON.stringify({
                vault: s.home,
                enabled: true,
                capture: false,
                weekly: false,
                daily: false,
              }),
            },
            c,
          );
          return JSON.parse(data);
        },
        ctx,
        { principal },
      );
      assert.ok(settings.online);
      const h = await testHarness(s, { plugins: [root], settings: "agent thing" }, ctx);
      try {
        async function say(text: string) {
          h.respond([fauxAssistantMessage([fauxText("OK")])]);
          assert.equal((await h.ask(text, ctx)).status, "done");
        }
        await say("/remember I keep a telescope.");
        const files = (section: string) => readdirSync(join(s.home, "AI Memory", section));
        assert.equal(files("10 - Inbox").length, 1);
        let received = "";
        const question = async (message = "What about my telescope?") => {
          h.respond([
            (c) => {
              received = JSON.stringify(c.messages.at(-1));
              return fauxAssistantMessage("OK");
            },
          ]);
          assert.equal((await h.ask(message, ctx)).status, "done");
        };
        await question("/recall telescope");
        assert.match(received, /I keep a telescope/);
        await question();
        assert.doesNotMatch(received, /I keep a telescope/);
        assert.match(received, /Current time:/);
        for (let i = 0; i < 50 && !files("02 - Journal").length; i++)
          await new Promise((r) => setTimeout(r, 30));
        assert.equal(files("02 - Journal").length, 1);
        await say("/memory temporary");
        await question();
        assert.doesNotMatch(received, /I keep a telescope|Current time:/);
        await say("Private chat.");
        await say("/remember Not allowed.");
        assert.equal(files("10 - Inbox").length, 1);
        assert.equal(files("02 - Journal").length, 1);
        await h.restart(ctx);
        await question();
        assert.doesNotMatch(received, /I keep a telescope|Current time:/);
        await say("/memory resume");
        await person(s, { name: "Guest", in: [h.session] }, ctx);
        await question();
        assert.doesNotMatch(received, /I keep a telescope|Current time:/);
        await say("/remember Shared sessions do not qualify.");
        assert.equal(files("10 - Inbox").length, 1);
        assert.deepEqual(h.errors, []);
        assert.deepEqual(s.errors, []);
      } finally {
        await h.close(ctx);
      }
    } finally {
      await s.close(ctx);
    }
  },
);

test(
  "native Global sign-ins authorize memory requests, rotate live and respect removal",
  { timeout: 45000 },
  async (t) => {
    const root = process.cwd();
    const s = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
    try {
      const principal = await owner(s, ctx);
      const auth = piProviders(s.host);
      const budget = withAbortSignal(AbortSignal.timeout(15000), ctx);
      // Prevent the built-in OpenRouter catalog from reaching the network in this test.
      const dispatched: string[] = [];
      const relevance: string[] = [];
      const states: { user: string; recent: string[] }[] = [];
      const original = globalThis.fetch;
      t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (["localhost", "127.0.0.1"].includes(url.hostname)) return original(input, init);
        if (url.pathname.endsWith("/systemone")) {
          const body = JSON.parse(String(init?.body));
          if (body.questions.relevant) {
            states.push(body.state);
            relevance.push(new Headers(init?.headers).get("authorization")!);
            return Response.json({ answers: { relevant: { type: "noul", noul: 0.97 } } });
          }
          dispatched.push(new Headers(init?.headers).get("authorization")!);
          return Response.json({ answers: { intent: { choice: "routine", probabilities: { routine: 1 } } } });
        }
        return Response.json({ data: [] });
      });
      assert.equal(await auth.ready(), false);
      const one = await signIn(s, "typesafe", "fixture-one");
      assert.equal(await auth.ready("typesafe"), true);
      assert.equal(await auth.ready(), false);
      await signIn(s, "openrouter", "fixture-two");
      assert.equal(await auth.ready(), true);
      await s.host.root(
        async (c) => {
          const rows = await c.get(ThingsList, { workspace: PI_WORKSPACE, kind: Memory.name, from: "" });
          const row = (await until(rows.list, (r) => r.rows.length > 0, c)).rows[0];
          assert.ok(row);
          const ref = await c.get(Memory.contract, { workspace: PI_WORKSPACE, thing: idOf(Memory, row)! });
          const admin = withTicks(ref, "manage")!;
          const value = await admin.control({ action: "load", value: "" }, c);
          assert.equal(JSON.parse(value).ready, true);
          assert.doesNotMatch(value, /fixture-one|fixture-two/);
          const saved = await admin.control(
            {
              action: "save",
              value: JSON.stringify({
                enabled: true,
                vault: s.home,
                capture: true,
                journal: false,
                daily: false,
                weekly: false,
              }),
            },
            c,
          );
          assert.equal(JSON.parse(saved).online, true);
          assert.doesNotMatch(saved, /fixture-one|fixture-two/);
        },
        budget,
        { principal },
      );
      const h = await testHarness(s, { plugins: [root], settings: "agent thing" }, ctx);
      try {
        h.respond([fauxAssistantMessage("OK")]);
        assert.equal((await h.ask("Hello", ctx)).status, "done");
        for (let i = 0; i < 60 && !dispatched.length; i++) await new Promise((r) => setTimeout(r, 30));
        assert.deepEqual(dispatched, ["Bearer fixture-one"]);
        // History comes from Pi even with journaling off. No notes yet, hence no foreground calls.
        const prior = ["First", "Second", "Third", "Fourth", "Fifth: " + "y".repeat(650)];
        for (const text of prior) {
          h.respond([fauxAssistantMessage("Assistant response, not user text")]);
          assert.equal((await h.ask(text, ctx)).status, "done");
        }
        assert.equal(states.length, 0);
        // A prior note from outside this chat qualifies for automatic injection.
        const seed = await testHarness(s, { plugins: [root], settings: "agent thing" }, ctx);
        try {
          seed.respond([fauxAssistantMessage("OK")]);
          assert.equal((await seed.ask("/remember The telescope is on the balcony.", ctx)).status, "done");
        } finally {
          await seed.close(ctx);
        }
        let injected = "",
          afterTool = "";
        h.respond([
          (c) => {
            injected = JSON.stringify(c.messages.at(-1));
            return fauxAssistantMessage([fauxToolCall("codemode", { code: "return 1" })], {
              stopReason: "toolUse",
            });
          },
          (c) => {
            afterTool = JSON.stringify(c.messages);
            return fauxAssistantMessage("OK");
          },
        ]);
        assert.equal((await h.ask("Where is my telescope?", ctx)).status, "done");
        assert.deepEqual(relevance, ["Bearer fixture-one"]);
        assert.match(injected, /telescope is on the balcony/);
        assert.doesNotMatch(injected, /## Personal Memory/);
        assert.equal(afterTool.match(/## Personal Memory/g)?.length, 1);
        assert.match(h.sections().get("silacode_memory") ?? "", /Recall silently/);
        assert.deepEqual(states, [{ user: "Where is my telescope?", recent: prior }]);
        assert.equal(
          afterTool.split("telescope is on the balcony").length,
          injected.split("telescope is on the balcony").length,
        );
        let next = "";
        h.respond([
          (c) => {
            next = JSON.stringify(c.messages);
            return fauxAssistantMessage("OK");
          },
        ]);
        assert.equal((await h.ask("Can you remind me where the telescope is?", ctx)).status, "done");
        assert.equal(next.match(/## Personal Memory/g)?.length, 1);
        const conversation = await (await h.harness(ctx)).durable.root(ctx);
        const history = JSON.stringify((await conversation.context(ctx)).entries);
        assert.match(history, /telescope is on the balcony/);
        assert.doesNotMatch(history, /## Personal Memory/);
        assert.equal(states.length, 2);
        assert.equal(states[1].recent.at(-1), "Where is my telescope?");
        assert.equal(
          next.split("telescope is on the balcony").length,
          injected.split("telescope is on the balcony").length,
        );
        assert.deepEqual(h.errors, []);
        const target = { scope: "global", session: h.session };
        const received: string[] = [];
        const io = transport(
          (name, signal) => auth.authorize(name, target, signal),
          async (_url, init) => {
            received.push(new Headers(init?.headers).get("authorization")!);
            return Response.json({ answers: {}, choices: [{ message: { content: '{"operations":[]}' } }] });
          },
        );
        await io.decide("jev", {}, {});
        await io.decide("luna", {}, {});
        await io.extract("sample");
        await io.generate(false, "", "");
        await signIn(s, "typesafe", "fixture-new", true);
        await io.decide("jev", {}, {});
        assert.deepEqual(received, [
          "Bearer fixture-one",
          "Bearer fixture-two",
          "Bearer fixture-two",
          "Bearer fixture-two",
          "Bearer fixture-new",
        ]);
        await s.host.root(
          async (c) => {
            const move = withTicks(await c.get(Workspace, { workspace: PI_WORKSPACE }), "move")!;
            await move.removeThing({ thing: one }, c);
          },
          budget,
          { principal },
        );
        assert.equal(await auth.ready(), false);
        await assert.rejects(io.decide("jev", {}, {}), /authorization unavailable/);
        assert.equal(received.length, 5);
      } finally {
        await h.close(ctx);
      }
    } finally {
      await s.close(ctx);
    }
  },
);

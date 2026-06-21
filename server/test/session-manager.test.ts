import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BridgeConfig } from "../src/config.js";
import type { CccClient } from "../src/ccc/ccc-client.js";
import { InMemoryEventStore } from "../src/sessions/event-store.js";
import { SessionManager } from "../src/sessions/session-manager.js";
import { WorkspaceService } from "../src/workspaces/workspace-service.js";

function config(root: string): BridgeConfig {
  return {
    host: "127.0.0.1",
    port: 8900,
    tokenEnv: "CCM_TOKEN",
    tokenSource: "env",
    token: "x".repeat(32),
    allowedPaths: [root],
    workspaceRoot: root,
    dataDir: path.join(root, ".ccm-bridge-test"),
    allowManualCwd: true,
    cccBin: "ccc",
    pollIntervalMs: 1000,
    eventBufferSize: 200,
    maxPromptBytes: 102400,
    maxWsMessageBytes: 262144,
    maxEventBytes: 524288,
    allowWideBind: false,
    allowHiddenCwd: false,
    logLevel: "info",
    cccTimeoutMs: 15000,
    webUiEnabled: false
  };
}

describe("SessionManager", () => {
  it("skips dead sessions reported by ccc ps", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const ccc = {
      listSessions: async () => ({
        ok: true,
        stdout: "",
        stderr: "",
        data: [
          { name: "dead-demo", cwd: root, alive: false },
          { name: "live-demo", cwd: root, alive: true, state: "ready" }
        ]
      })
    } as unknown as CccClient;

    const manager = new SessionManager(
      cfg,
      ccc,
      new WorkspaceService(cfg),
      new InMemoryEventStore(20)
    );

    const sessions = await manager.list();

    expect(sessions.map((session) => session.name)).toEqual(["live-demo"]);
  });

  it("uses a safe internal ccc session name while preserving the display name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const cccCalls: Array<{ name: string; cwd: string }> = [];
    const ccc = {
      runSession: async (name: string, cwd: string, backend: string) => {
        cccCalls.push({ name, cwd });
        expect(backend).toBe("codex");
        return { ok: true, stdout: "", stderr: "", data: { name } } as const;
      }
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({
      name: "Feature branch / prod?",
      backend: "codex",
      workspaceId: "demo-app"
    });
    const realRoot = await realpath(root);

    expect(session.name).toBe("Feature branch / prod?");
    expect(session.backend).toBe("codex");
    expect(session.cccName).toBe(cccCalls[0].name);
    expect(cccCalls[0].name).toMatch(/^feature-branch-prod-[a-f0-9]{8}$/);
    expect(cccCalls[0].cwd).toBe(path.join(realRoot, "demo-app"));
  });

  it("returns a session when ccc reports startup failure after creating tmux session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    let cccName = "";
    const ccc = {
      runSession: async (name: string) => {
        cccName = name;
        return {
          ok: false,
          stdout: "",
          stderr: "startup prompt",
          code: "CCC_COMMAND_FAILED",
          message: "startup prompt"
        } as const;
      },
      listSessions: async () => ({
        ok: true,
        stdout: "",
        stderr: "",
        data: [
          {
            name: cccName,
            cwd: path.join(root, "demo-app"),
            backend: "codex",
            alive: true,
            state: "choosing"
          }
        ]
      })
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({
      name: "Codex prompt",
      backend: "codex",
      workspaceId: "demo-app"
    });

    expect(session.name).toBe("Codex prompt");
    expect(session.backend).toBe("codex");
    expect(session.state).toBe("choosing");
  });

  it("falls back to a generic ccc name when the display name has no ascii slug", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    let cccName = "";
    const ccc = {
      runSession: async (name: string) => {
        cccName = name;
        return { ok: true, stdout: "", stderr: "", data: { name } } as const;
      }
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({
      name: "测试 会话",
      workspaceId: "demo-app"
    });

    expect(session.name).toBe("测试 会话");
    expect(cccName).toMatch(/^session-[a-f0-9]{8}$/);
  });

  it("submits command replies with Enter while a session is choosing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const calls: string[] = [];
    const ccc = {
      runSession: async (name: string) => {
        return { ok: true, stdout: "", stderr: "", data: { name } } as const;
      },
      input: async (_name: string, command: string) => {
        calls.push(`input:${command}`);
        return { ok: true, stdout: "", stderr: "", data: { name: "demo" } } as const;
      },
      key: async (_name: string, key: string) => {
        calls.push(`key:${key}`);
        return { ok: true, stdout: "", stderr: "", data: { name: "demo", key } } as const;
      }
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({
      name: "Demo",
      workspaceId: "demo-app"
    });
    session.state = "choosing";

    await expect(manager.sendCommand(session.sessionId, "cmsg_abcdef", "1")).resolves.toEqual({ delivered: true });
    expect(calls).toEqual(["input:1", "key:Enter"]);
    expect(session.state).toBe("thinking");
  });

  it("reads files only from the session cwd", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const ccc = {
      runSession: async (name: string) => {
        return { ok: true, stdout: "", stderr: "", data: { name } } as const;
      }
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({
      name: "Demo",
      workspaceId: "demo-app"
    });
    await mkdir(session.cwd, { recursive: true });
    await writeFile(path.join(session.cwd, "report.md"), "# Report\n\nHello", "utf8");
    await writeFile(path.join(root, "outside.md"), "# Outside", "utf8");

    await expect(manager.readFile(session.sessionId, "report.md")).resolves.toMatchObject({
      name: "report.md",
      relative_path: "report.md",
      language: "markdown",
      content: "# Report\n\nHello",
      truncated: false
    });
    await expect(manager.resolveFiles(session.sessionId, [
      "report.md",
      "missing.md",
      path.join(root, "outside.md")
    ])).resolves.toMatchObject({
      files: [
        {
          name: "report.md",
          relative_path: "report.md",
          language: "markdown"
        }
      ]
    });
    await expect(manager.readFile(session.sessionId, path.join(root, "outside.md"))).rejects.toThrow("PATH_NOT_ALLOWED");
  });

  it("reads images as base64 and serves generated images from the OS temp dir", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const ccc = {
      runSession: async (name: string) => {
        return { ok: true, stdout: "", stderr: "", data: { name } } as const;
      }
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({ name: "Demo", workspaceId: "demo-app" });
    await mkdir(session.cwd, { recursive: true });

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64"
    );

    // Image inside the session cwd: returned as base64 with a mime type.
    await writeFile(path.join(session.cwd, "in-cwd.png"), png);
    await expect(manager.readFile(session.sessionId, "in-cwd.png")).resolves.toMatchObject({
      name: "in-cwd.png",
      encoding: "base64",
      mime: "image/png",
      truncated: false,
      content: png.toString("base64")
    });

    // Generated image in the OS temp dir (e.g. media-tools' /tmp/*.png): allowed.
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ccm-generated-"));
    const generated = path.join(tempDir, "gemini-image.png");
    await writeFile(generated, png);
    await expect(manager.readFile(session.sessionId, generated)).resolves.toMatchObject({
      encoding: "base64",
      mime: "image/png",
      content: png.toString("base64")
    });

    // A non-image file in the temp dir stays blocked — the allowance is image-only.
    const outsideText = path.join(tempDir, "notes.md");
    await writeFile(outsideText, "# secret", "utf8");
    await expect(manager.readFile(session.sessionId, outsideText)).rejects.toThrow("PATH_NOT_ALLOWED");
  });

  it("lists previewable markdown and code files in the session cwd", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const ccc = {
      runSession: async (name: string) => {
        return { ok: true, stdout: "", stderr: "", data: { name } } as const;
      }
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({
      name: "Demo",
      workspaceId: "demo-app"
    });

    await mkdir(path.join(session.cwd, "src"), { recursive: true });
    await mkdir(path.join(session.cwd, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(session.cwd, ".hidden"), { recursive: true });
    await mkdir(path.join(session.cwd, ".ccm-mobile", "uploads"), { recursive: true });
    await writeFile(path.join(session.cwd, "README.md"), "# Demo", "utf8");
    await writeFile(path.join(session.cwd, "src", "main.ts"), "export {}", "utf8");
    await writeFile(path.join(session.cwd, "photo.png"), "not a real png", "utf8");
    await writeFile(path.join(session.cwd, "node_modules", "pkg", "index.js"), "module.exports = {}", "utf8");
    await writeFile(path.join(session.cwd, ".hidden", "secret.md"), "# Secret", "utf8");
    await writeFile(path.join(session.cwd, ".ccm-mobile", "uploads", "prompt.md"), "# Upload", "utf8");

    const result = await manager.listFiles(session.sessionId);
    const relativePaths = result.files.map((file) => file.relative_path);

    expect(relativePaths).toEqual(["README.md", "src/main.ts"]);
    expect(result.files[0]).toMatchObject({
      name: "README.md",
      language: "markdown"
    });
  });

  it("stores uploaded images inside the session cwd", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const ccc = {
      runSession: async (name: string) => {
        return { ok: true, stdout: "", stderr: "", data: { name } } as const;
      }
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({
      name: "Demo",
      workspaceId: "demo-app"
    });
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64"
    );
    const begin = manager.beginImageUpload(session.sessionId, "photo.png", "image/png", image.length);
    manager.appendImageUploadChunk(session.sessionId, begin.upload_id, 0, image.toString("base64"));

    await expect(manager.finishImageUpload(session.sessionId, begin.upload_id)).resolves.toMatchObject({
      file: {
        name: expect.stringMatching(/photo\.png$/),
        relative_path: expect.stringContaining(".ccm-mobile/uploads/"),
        language: "image",
        bytes: image.length
      }
    });
  });

  it("returns persisted transcript pages on attach and messages.list", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const ccc = {
      runSession: async (name: string) => {
        return { ok: true, stdout: "", stderr: "", data: { name } } as const;
      },
      history: async () => {
        return {
          ok: true,
          stdout: "",
          stderr: "",
          data: [
            { id: "hist_1", role: "user", text: "first prompt", createdAt: "2026-01-01T00:00:01.000Z" },
            { id: "hist_2", role: "assistant", text: "first response", createdAt: "2026-01-01T00:00:02.000Z" },
            { id: "hist_3", role: "user", text: "second prompt", createdAt: "2026-01-01T00:00:03.000Z" }
          ]
        } as const;
      },
      read: async () => {
        return {
          ok: true,
          stdout: "",
          stderr: "",
          data: {
            state: "ready",
            output: "second response",
            items: [
              { id: "hist_3", role: "user", text: "second prompt" },
              { id: "hist_4", role: "assistant", text: "second response" }
            ]
          }
        } as const;
      }
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({
      name: "Demo",
      workspaceId: "demo-app"
    });

    const attached = await manager.attach(session.sessionId);
    expect(attached.items.map((item) => item.text)).toEqual([
      "first prompt",
      "first response",
      "second prompt",
      "second response"
    ]);

    const page = await manager.messages(session.sessionId, 4, 2);
    expect(page).toMatchObject({
      has_more: true,
      next_before: 2
    });
    expect(page.items.map((item) => item.text)).toEqual(["first response", "second prompt"]);
  });

  it("serializes a pending approval with snake_case expires_at on attach", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const ccc = {
      runSession: async (name: string) =>
        ({ ok: true, stdout: "", stderr: "", data: { name } }) as const,
      history: async () => ({ ok: true, stdout: "", stderr: "", data: [] }) as const,
      read: async () =>
        ({
          ok: true,
          stdout: "",
          stderr: "",
          data: {
            state: "choosing",
            output: "",
            items: [],
            pendingApproval: {
              operationKind: "choice",
              description: "Pick an option",
              paths: [],
              contentHash: "hash-1",
              actions: ["choice"],
              choices: [
                { value: "1", label: "Yes" },
                { value: "2", label: "No" }
              ]
            }
          }
        }) as const
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({ name: "Choose", workspaceId: "demo-app" });
    const attached = await manager.attach(session.sessionId);

    const approval = attached.pending_approval as Record<string, unknown> | undefined;
    expect(approval).toBeDefined();
    expect(typeof approval!.expires_at).toBe("string");
    // expiry is in the future (not instantly expired) and snake_case-only.
    expect(new Date(approval!.expires_at as string).getTime()).toBeGreaterThan(Date.now());
    expect(approval!.approval_id).toEqual(expect.stringMatching(/^appr_/));
    expect("expiresAt" in approval!).toBe(false);
  });

  it("captures badcase artifacts on snapshot and attaches them to feedback", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const rawStdout = JSON.stringify({ output: "buggy response", lines: ["● buggy response"] });
    const ccc = {
      runSession: async (name: string) =>
        ({ ok: true, stdout: "", stderr: "", data: { name } } as const),
      read: async () =>
        ({
          ok: true,
          stdout: rawStdout,
          stderr: "",
          data: { state: "ready", output: "buggy response" }
        } as const)
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({ name: "Demo", workspaceId: "demo-app" });
    await manager.applySnapshot(session.sessionId);

    const result = await manager.submitFeedback(session.sessionId, {
      messageSeq: 1,
      messageId: "msg_1",
      verdict: "format_error",
      note: "chrome leaked into the bubble"
    });
    expect(result.artifacts_missing).toBe(false);
    expect(result.feedback_id).toMatch(/^fb_/);

    const dir = path.join(cfg.dataDir, "feedback");
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const body = await readFile(path.join(dir, files[0]), "utf8");
    const saved = JSON.parse(body.trim());
    expect(saved.verdict).toBe("format_error");
    expect(saved.message_seq).toBe(1);
    expect(saved.artifacts.raw_stdout).toBe(rawStdout);
    expect(saved.artifacts.render_text).toBe("buggy response");
  });

  it("marks feedback as artifacts_missing when the snapshot was never archived", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");
    const ccc = {
      runSession: async (name: string) =>
        ({ ok: true, stdout: "", stderr: "", data: { name } } as const),
      read: async () =>
        ({ ok: true, stdout: "", stderr: "", data: { state: "ready" } } as const)
    } as unknown as CccClient;

    const manager = new SessionManager(cfg, ccc, workspaces, new InMemoryEventStore(20));
    const session = await manager.run({ name: "Demo", workspaceId: "demo-app" });

    const result = await manager.submitFeedback(session.sessionId, {
      messageSeq: 999,
      verdict: "other"
    });
    expect(result.artifacts_missing).toBe(true);
  });

  it("emits assistant_message when a reply first arrives via items (empty output) then settles into output", async () => {
    // Regression: a fresh claude session's first reply ("OK") was never rendered.
    // Race: an early poll captures the pane where parsed `items` already contain the
    // assistant reply, but `extractLastResponse` (the `output`/lastResponse field) is
    // still empty (idle ❯ prompt not yet settled). applySnapshot's items block persists
    // the reply via replaceIfLonger WITHOUT emitting an event; the next poll's output
    // block then finds the transcript tail already equals the assistant reply, so
    // appendIfNewTail returns created:false and no assistant_message event is ever emitted.
    const root = await mkdtemp(path.join(os.tmpdir(), "ccm-sessions-"));
    const cfg = config(root);
    const workspaces = new WorkspaceService(cfg);
    await workspaces.create("demo-app");

    let pollCount = 0;
    const ccc = {
      runSession: async (name: string) =>
        ({ ok: true, stdout: "", stderr: "", data: { name } } as const),
      read: async () => {
        pollCount += 1;
        const items = [
          { id: "hist_1", role: "user", text: "say OK" },
          { id: "hist_2", role: "assistant", text: "OK" }
        ];
        // Poll 1: reply present in items, but output/lastResponse not yet extractable.
        if (pollCount === 1) {
          return { ok: true, stdout: "", stderr: "", data: { state: "ready", items } } as const;
        }
        // Poll 2+: settled frame — output now carries the reply too.
        return { ok: true, stdout: "", stderr: "", data: { state: "ready", output: "OK", items } } as const;
      }
    } as unknown as CccClient;

    const events = new InMemoryEventStore(50);
    const manager = new SessionManager(cfg, ccc, workspaces, events);
    const session = await manager.run({ name: "Demo", workspaceId: "demo-app" });

    await manager.applySnapshot(session.sessionId); // poll 1: items only
    await manager.applySnapshot(session.sessionId); // poll 2: output settles

    const stored = events.listAfter(session.sessionId, 0);
    const assistantEvents = (Array.isArray(stored) ? stored : []).filter(
      (e) => e.event.kind === "assistant_message"
    );
    expect(assistantEvents.length).toBeGreaterThan(0);
    expect((assistantEvents.at(-1)!.event as { text: string }).text).toContain("OK");
  });
});

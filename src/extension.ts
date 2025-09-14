/**
 * JarNox Command Copilot (Demo UI)
 * --------------------------------
 * What this file does:
 * - Adds a Copilot-style **sidebar panel** in VS Code
 * - The panel has a text box + "Apply" button
 * - When you press "Apply", it sends the text to the extension (no LLM yet),
 *   and the extension simply inserts that text into your open editor
 *   (optionally as a comment) – this is just a demo to wire up the UI.
 *
 * How it works (high level):
 * 1) We register a "Webview View" provider → this draws a custom HTML UI in the sidebar.
 * 2) That webview can send messages to the extension (and vice-versa).
 * 3) On "apply", we read the open editor and insert text at the cursor(s).
 *
 * You can replace the "apply" behavior later with your LLM logic.
 */

import * as vscode from 'vscode';

/* -----------------------------------------------------------------------------
   1) Small helpers for inserting text as comments
   ----------------------------------------------------------------------------- */

/**
 * Given a VS Code language ID, return an appropriate **line comment prefix**.
 * We only handle a few common ones for the demo. You can add more later.
 */
function commentPrefix(langId: string): string {
  // Python, Bash/Shell, YAML → use "# "
  if (langId === 'python' || langId === 'shellscript' || langId === 'yaml') return '# ';
  // HTML → use <!--  -->
  if (langId === 'html') return '<!-- ';
  // Everything else (JS/TS/JSON/etc.) → use // 
  return '// ';
}

/**
 * Some languages (like HTML) have a **closing** part of a comment. Others don't.
 */
function commentSuffix(langId: string): string {
  return langId === 'html' ? ' -->' : '';
}

/**
 * Insert a given string at **all active carets** (multi-cursor friendly).
 * - If text doesn't end with a newline, we add one for a clean insert.
 */
async function insertAtCursors(editor: vscode.TextEditor, text: string) {
  await editor.edit((ed) => {
    for (const sel of editor.selections) {
      const toInsert = text.endsWith('\n') ? text : text + '\n';
      ed.insert(sel.active, toInsert);
    }
  });
}

/* -----------------------------------------------------------------------------
   2) Webview View Provider (builds the sidebar UI)
   -----------------------------------------------------------------------------
   A "WebviewViewProvider" creates a **panel inside the VS Code UI** (like Copilot).
   - VS Code hosts our HTML/CSS/JS in a sandboxed iframe (the "webview").
   - We can **postMessage** from webview → extension, and extension → webview.
   - This is how the "Apply" button triggers inserts in the editor.
 ----------------------------------------------------------------------------- */

class CommandViewProvider implements vscode.WebviewViewProvider {
  /** The view id must match what you declare in package.json → contributes.views.explorer[].id */
  public static readonly viewId = 'jarnox.commandView';

  constructor(private readonly context: vscode.ExtensionContext) {}

  /**
   * VS Code calls this when it needs to show (or restore) your view.
   * Here we:
   *  - enable scripts in the webview,
   *  - set the HTML document,
   *  - and wire up message handling.
   */
  resolveWebviewView(webviewView: vscode.WebviewView) {
    const { webview } = webviewView;

    // Allow running JS in our webview (needed for the "Apply" button to work)
    webview.options = { enableScripts: true };

    // A "nonce" is just a random string we put into the CSP and tags,
    // so the browser will allow only scripts/styles with that exact nonce.
    const nonce = this.nonce();

    // Build the HTML for the panel (with inline comments inside the HTML/JS as well)
    webview.html = this.html(webview, nonce);

    // This listens for messages sent from the webview JS (window.parent → extension)
    webview.onDidReceiveMessage(async (msg) => {
      // We support one message type in the demo: { type: 'apply', text: string }
      if (msg?.type === 'apply') {
        const editor = vscode.window.activeTextEditor;

        // If no file is open, some actions (like create file) can still proceed.

        const userPrompt = String(msg.text ?? '').trim();
        if (!userPrompt) {
          vscode.window.showInformationMessage('Please enter a prompt first.');
          return;
        }

        try {
          const generated = await vscode.window.withProgress<string>({
            location: vscode.ProgressLocation.Notification,
            title: 'Generating code…',
            cancellable: false,
          }, async () => {
            const raw = await callOllama(buildModelPrompt(userPrompt));
            const unwrapped = unwrapCodeFence(raw);
            return stripComments(unwrapped);
          });

          // If the model responded with an action JSON, execute it
          const maybeAction = parseModelAction(generated);
          if (maybeAction) {
            await tryExecuteAction(maybeAction);
            webview.postMessage({ type: 'applied', text: JSON.stringify(maybeAction) });
            return;
          }

          if (!generated) {
            vscode.window.showWarningMessage('No code was generated.');
            return;
          }

          if (!editor) {
            vscode.window.showInformationMessage('Open a file to insert generated code.');
            return;
          }

          await insertAtCursors(editor, generated);
          webview.postMessage({ type: 'applied', text: generated });
        } catch (err: any) {
          const emsg = err?.message || String(err) || 'Unknown error';
          vscode.window.showErrorMessage(`Generation failed: ${emsg}`);
          webview.postMessage({ type: 'applied', text: `Error: ${emsg}` });
        }
      }
    });
  }

  /**
   * Tiny random string (nonce) for CSP. Prevents other scripts/styles from running.
   */
  private nonce() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    return s;
  }

  /**
   * Returns the **HTML** for the sidebar.
   * Notes:
   *  - We set a strict Content-Security-Policy (CSP) to keep things safe.
   *  - We inline CSS/JS for simplicity (you can split to files later).
   *  - There are lots of comments inside so you can tweak the UI easily.
   */
  private html(webview: vscode.Webview, nonce: string) {
    // Build a safe CSP that:
    //  - blocks all by default,
    //  - allows images from data: (for possible inline icons later),
    //  - allows our inline <style> and <script> tags only if they have the right nonce.
    const csp = [
      "default-src 'none'",
      'img-src data:',
      `style-src 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`
    ].join('; ');

    // Return a full HTML page as a string
    return /* html */ `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <!-- Strict security policy so only our own script/style run -->
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">

  <!-- Simple styles for a clean, VS Code-like dark panel -->
  <style nonce="${nonce}">
    :root { --bg:#252526; --chip:#2d2d2d; --txt:#ddd; --muted:#aaa; --acc:#007acc; }
    * { box-sizing: border-box; }
    body { margin:0; background:var(--bg); color:var(--txt); font-family: ui-sans-serif, system-ui, Arial; }

    .wrap { display:flex; flex-direction:column; height:100vh; }
    .header { padding:10px 12px; font-weight:600; border-bottom:1px solid #000; }

    .content { padding:10px 12px; display:flex; flex-direction:column; gap:8px; }
    .row { display:flex; gap:8px; align-items:center; }

    /* Input box styling */
    input[type="text"] {
      flex:1;
      padding:8px 10px;
      border-radius:6px;
      border:1px solid #333;
      background:#1a1a1a;
      color:var(--txt);
    }

    /* Button styling */
    button {
      padding:8px 12px;
      border-radius:6px;
      border:1px solid #333;
      background:var(--acc);
      color:#fff;
      cursor:pointer;
    }

    /* Small helper text color/size */
    .small { color:var(--muted); font-size:12px; }

    /* Log area to show what was inserted */
    .log {
      margin-top:6px;
      padding:8px;
      border-radius:6px;
      background:var(--chip);
      white-space:pre-wrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }

    /* Checkbox label alignment */
    label { display:flex; gap:6px; align-items:center; font-size:12px; color:var(--muted); }
  </style>
  <title>JarNox Command Copilot (Demo)</title>
  </head>
<body>
  <div class="wrap">
    <!-- The title bar of the panel -->
    <div class="header">JarNox Command Copilot (Demo)</div>

    <!-- The main content area -->
    <div class="content">
      <!-- One row: text input + Apply button -->
      <div class="row">
        <!-- User types their "command" here (e.g., "add variable a = 5") -->
        <input id="cmd" type="text" placeholder="Type a command… e.g., add variable a = 5" />
        <!-- Clicking this sends a message to the extension to apply the text -->
        <button id="apply">Apply</button>
      </div>

      <!-- Info about insertion behavior -->
      <div class="small">Generated code is inserted without comments.</div>

      <!-- Friendly explanation: this is a UI demo (no LLM calls yet) -->
      <div class="small">This demo does not call any API. It simply inserts your command text into the editor.</div>

      <!-- A small log area to show "what was inserted" (with timestamp) -->
      <div id="log" class="log"></div>
    </div>
  </div>

  <!-- Webview-side script: handles button click, Enter key, and messages -->
  <script nonce="${nonce}">
    // VS Code gives us this function to talk to the extension code
    const vscode = acquireVsCodeApi();

    // Helper to get elements
    const $ = (s) => document.querySelector(s);

    // Grab our UI elements
    const cmd = $('#cmd');
    const btn = $('#apply');
    const log = $('#log');

    /**
     * Called when user clicks "Apply" or presses Enter.
     * Sends a message to the extension with:
     *  - the text from the input box
     *  - whether to insert it as a comment
     */
    function apply() {
      const text = (cmd.value || '').trim();
      if (!text) return; // ignore empty input

      // Send a message to the extension (we always insert as a comment)
      vscode.postMessage({ type: 'apply', text });

      // Clear input after sending
      cmd.value = '';
    }

    // Click handler for the button
    btn.addEventListener('click', apply);

    // Allow pressing Enter (without Shift) to submit quickly
    cmd.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        apply();
      }
    });

    /**
     * Listen for messages FROM the extension (e.g., "applied" status)
     * We prepend a timestamped line to the log so you can see history.
     */
    window.addEventListener('message', (ev) => {
      const msg = ev.data || {};
      if (msg.type === 'applied') {
        const now = new Date().toLocaleTimeString();
        // Use escaped backticks and placeholders so TS doesn't interpolate here
        log.textContent = \`[\${now}] Inserted: \${msg.text}\n\` + log.textContent;
      }
    });
  </script>
  </body>
  </html>
    `;
  }
}

/* -----------------------------------------------------------------------------
   3) Extension entry points
   ----------------------------------------------------------------------------- */

/**
 * Called once when your extension is activated.
 * We register our sidebar provider and an optional command to show it.
 */
export function activate(context: vscode.ExtensionContext) {
  // Create and register the sidebar provider (this draws the panel UI)
  const provider = new CommandViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(CommandViewProvider.viewId, provider)
  );

  /**
   * Optional: a command to "show" the panel from the Command Palette.
   * NOTE: Our view is under the Explorer sidebar by default.
   * If the Explorer isn't visible, we briefly toggle it to bring focus there.
   */
  const show = vscode.commands.registerCommand('jarnox.commandCopilot.show', async () => {
    // Focus the Explorer view container; the custom view shows automatically
    await vscode.commands.executeCommand('workbench.view.explorer');
  });

  // Make sure VS Code cleans this up when the extension deactivates
  context.subscriptions.push(show);
}

/**
 * Called when the extension is deactivated (e.g., VS Code is closing).
 * We don't need to do anything special in this demo.
 */
export function deactivate() {}

/* -----------------------------------------------------------------------------
   4) LLM Integration: call Ollama /api/generate and extract .response
   ----------------------------------------------------------------------------- */

// Shape the model prompt to support action responses
function buildModelPrompt(user: string): string {
  return [
    'You are a VS Code automation agent. Decide the best response format:',
    '',
    'If the user requests creating or modifying files, respond ONLY with a single JSON object:',
    '{"action":"create_file|append_file|insert_code","path":"relative/path?","content":"string"}',
    '- create_file: create a new file at path with content',
    '- append_file: append content to existing file (create if missing)',
    '- insert_code: insert code into the current editor (no path)',
    'Rules:',
    '- Do not include explanations or backticks',
    '- Use Unix-style forward slashes in paths',
    '- Keep content exactly as intended (no extra commentary)',
    '',
    'Otherwise, if the user wants code to paste, reply with ONLY the code (you may use a fenced code block).',
    '',
    'User request:',
    user
  ].join('\n');
}

async function callOllama(prompt: string): Promise<string> {
  const payload = {
    model: 'llama3.2:latest',
    prompt,
    temperature: 0.7,
    max_tokens: 100,
    stream: false,
  };

  const resp = await fetch('http://72.60.98.171:11434/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const body = await resp.text();
  try {
    const json = JSON.parse(body) as any;
    if (typeof json?.response === 'string') return json.response;
  } catch { /* fall through */ }

  // If server streamed NDJSON, stitch .response fields together
  const lines = body.split(/\r?\n/).filter(Boolean);
  if (lines.length > 1) {
    const combined = lines.map((l) => {
      try { return (JSON.parse(l) as any).response || ''; } catch { return ''; }
    }).join('');
    if (combined) return combined;
  }

  throw new Error(`Unexpected response from server: ${body.slice(0, 200)}…`);
}

// If the LLM returns fenced code blocks, unwrap them to just the code
function unwrapCodeFence(text: string): string {
  if (!text) return '';
  const fence = '```';
  const start = text.indexOf(fence);
  const end = text.lastIndexOf(fence);
  if (start !== -1 && end !== -1 && end > start) {
    let inner = text.slice(start + fence.length, end);
    // Drop an optional first line language tag
    inner = inner.replace(/^\s*[A-Za-z0-9_+#.\-]*\s*\n/, '');
    return inner.trim();
  }
  return text.trim();
}

// Remove common comment styles to keep only code
function stripComments(text: string): string {
  if (!text) return '';
  let out = text;
  // Remove HTML/XML comments
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  // Remove C/JS-style block comments
  out = out.replace(/\/\*[\s\S]*?\*\//g, '');
  // Remove full-line // comments
  out = out.replace(/^\s*\/\/.*$/gm, '');
  // Remove full-line # comments (preserve shebang like #!)
  out = out.replace(/^\s*#(?!\!).*$/gm, '');
  // Trim trailing spaces and collapse multiple blank lines
  out = out
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/g, ''))
    .filter((l, i, arr) => {
      // drop consecutive blank lines
      return l.trim() !== '' || (i > 0 && arr[i - 1].trim() !== '');
    })
    .join('\n')
    .trim();
  return out;
}

type ModelAction = { action: 'create_file' | 'append_file' | 'insert_code'; path?: string; content?: string };

// Try to parse an action object from model output
function parseModelAction(text: string): ModelAction | null {
  const t = (text || '').trim();
  if (!t) return null;
  // Quick reject if it doesn't look like JSON
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  const candidate = t.slice(start, end + 1);
  try {
    const obj = JSON.parse(candidate);
    if (typeof obj?.action !== 'string') return null;
    const action = obj.action as string;
    if (!['create_file', 'append_file', 'insert_code'].includes(action)) return null;
    const out: ModelAction = { action: action as any };
    if (typeof obj.path === 'string') out.path = obj.path;
    if (typeof obj.content === 'string') out.content = obj.content;
    return out;
  } catch {
    return null;
  }
}

async function tryExecuteAction(act: ModelAction) {
  if (act.action === 'insert_code') {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('Open a file to insert code.');
      return;
    }
    const content = (act.content ?? '').toString();
    const code = stripComments(unwrapCodeFence(content));
    if (!code) return;
    await insertAtCursors(editor, code);
    return;
  }

  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    vscode.window.showWarningMessage('No workspace open. Cannot perform file operations.');
    return;
  }
  const root = folders[0].uri;
  const relPath = (act.path || '').replace(/^([/\\])+/, '');
  if (!relPath) {
    vscode.window.showWarningMessage('Missing path for file action.');
    return;
  }
  const segments = relPath.split(/[\/\\]+/).filter(Boolean);
  const target = vscode.Uri.joinPath(root, ...segments);
  // Prevent path escaping workspace by verifying normalized prefix
  const rootPath = root.path.endsWith('/') ? root.path : root.path + '/';
  if (!target.path.startsWith(rootPath)) {
    vscode.window.showErrorMessage('Refused to write outside the workspace.');
    return;
  }
  const parentDir = segments.length > 1 ? vscode.Uri.joinPath(root, ...segments.slice(0, -1)) : root;
  await vscode.workspace.fs.createDirectory(parentDir);

  if (act.action === 'create_file') {
    const data = new TextEncoder().encode(act.content ?? '');
    await vscode.workspace.fs.writeFile(target, data);
  } else if (act.action === 'append_file') {
    let existing = '';
    try {
      const buf = await vscode.workspace.fs.readFile(target);
      const decoder = new TextDecoder();
      existing = decoder.decode(buf);
    } catch { /* file may not exist */ }
    const combined = existing + (existing.endsWith('\n') || existing === '' ? '' : '\n') + (act.content ?? '');
    await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(combined));
  }

  // Open the file in the editor
  try {
    const doc = await vscode.workspace.openTextDocument(target);
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch { /* ignore */ }
}

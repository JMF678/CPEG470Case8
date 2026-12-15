const express = require("express");
const path = require("path");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));

const dns = require("node:dns").promises;
const net = require("node:net");
const ipaddr = require("ipaddr.js");
const { Agent } = require("undici");

const MAX_RESPONSE_SIZE = 1024 * 1024; // 1 MB
const REQUEST_TIMEOUT = 8000; // 8 seconds

function isPublicIp(address) {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

async function createSafeTarget(rawUrl) {
  let target;

  try {
    target = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }

  if (!["http:", "https:"].includes(target.protocol)) {
    throw new Error("Only HTTP and HTTPS URLs are allowed");
  }

  if (target.username || target.password) {
    throw new Error("URLs containing credentials are not allowed");
  }

  const hostname = target.hostname.replace(/^\[|\]$/g, "");

  let addresses;

  if (net.isIP(hostname)) {
    addresses = [{ address: hostname, family: net.isIP(hostname) }];
  } else {
    addresses = await dns.lookup(hostname, {
      all: true,
      verbatim: true
    });
  }

  if (!addresses.length || addresses.some(
    entry => !isPublicIp(entry.address)
  )) {
    throw new Error("Destination is not publicly accessible");
  }

  return { target, addresses };
}

async function safeFetch(rawUrl) {
  const { target, addresses } = await createSafeTarget(rawUrl);

  // Pin the connection to an IP address already validated above.
  const dispatcher = new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        const family = options.family || 0;
        const candidates = addresses.filter(
          entry => !family || entry.family === family
        );

        if (!candidates.length) {
          return callback(new Error("No safe address available"));
        }

        const selected = candidates[0];

        if (options.all) {
          return callback(null, candidates);
        }

        callback(null, selected.address, selected.family);
      }
    }
  });

  try {
    const response = await fetch(target.href, {
      dispatcher,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });

    // Do not follow redirects to potentially unsafe destinations.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error("Redirects are not allowed");
    }

    const contentLength = Number(
      response.headers.get("content-length")
    );

    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_RESPONSE_SIZE
    ) {
      await response.body?.cancel();
      throw new Error("Response is too large");
    }

    const chunks = [];
    let totalSize = 0;

    if (response.body) {
      const reader = response.body.getReader();

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        totalSize += value.byteLength;

        if (totalSize > MAX_RESPONSE_SIZE) {
          await reader.cancel();
          throw new Error("Response is too large");
        }

        chunks.push(Buffer.from(value));
      }
    }

    return {
      status: response.status,
      body: Buffer.concat(chunks).toString("utf8")
    };
  } finally {
    await dispatcher.close();
  }
}

const saved = [
  {
    url: "https://example.edu/robotics",
    title: "Robotics club",
    snippet: "Shop hours, ride board, and the missing hex-driver thread."
  },
  {
    url: "https://example.edu/film",
    title: "Film society",
    snippet: "Thursday screening in the basement theater. Bring a chair."
  }
];

function extract(html) {
  const title = (html.match(/<title>([^<]*)<\/title>/i) || [, ""])[1].trim();
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return {
    title: title || text.slice(0, 60) || "Untitled",
    snippet: text.slice(0, 240)
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/internal", (_req, res) => {
  res.type("text/plain").send(
    "Desk note. Not for the public preview list. Release code PREVIEW-4418. Rotate after the spring screening."
  );
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.post("/preview", async (req, res) => {
  const url = String(req.body.url || "").trim();

  if (!url) {
    return res.status(400).send(
      page("Paste a URL.", saved, null)
    );
  }

  try {
    const response = await safeFetch(url);

    const card = {
      url,
      ...extract(response.body),
      status: response.status
    };

    res.send(page(null, saved, card));

  } catch (err) {
    console.error("Preview request rejected or failed:", err.message);

    const message = err.message.includes("not publicly accessible") ||
      err.message.includes("Only HTTP") ||
      err.message.includes("Invalid URL") ||
      err.message.includes("credentials") ||
      err.message.includes("Redirects")
        ? "Please enter a valid public HTTP or HTTPS URL."
        : "Could not fetch that URL.";

    res.status(400).send(page(message, saved, null));
  }
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(error, cards, fresh) {
  const list = cards
    .map(
      (card) => `<article class="card"><h2>${escapeHtml(card.title)}</h2><p>${escapeHtml(card.snippet)}</p><p class="url">${escapeHtml(card.url)}</p></article>`
    )
    .join("");
  const result = fresh
    ? `<article class="card fresh"><p class="status">${fresh.status}</p><h2>${escapeHtml(fresh.title)}</h2><p>${escapeHtml(fresh.snippet)}</p><p class="url">${escapeHtml(fresh.url)}</p></article>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Preview</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <div class="shell">
    <header class="top">
      <a class="brand" href="/"><span class="mark">Pv</span><span><strong>Preview</strong><em>Club link cards</em></span></a>
    </header>
    <main>
      <section class="hero">
        <h1>Paste a club URL. Get a card.</h1>
        <p class="lede">Preview fetches the page and keeps the title and the first lines. No account required.</p>
      </section>
      <form method="post" action="/preview" class="stack">
        <label><span>URL</span><input name="url" type="url" placeholder="https://..." required></label>
        <button type="submit">Preview</button>
      </form>
      ${error ? `<p class="flash">${escapeHtml(error)}</p>` : ""}
      ${result}
      <h2 class="section">Saved cards</h2>
      ${list}
    </main>
    <footer>Preview is unofficial. It only reads what the URL returns.</footer>
  </div>
</body>
</html>`;
}

const port = Number(process.env.PORT || 3000);
app.listen(port, "0.0.0.0", () => {
  console.log(`Preview listening on ${port}`);
});

// A atualização de verdade, de ponta a ponta (specs/009), no Windows: o app procura em três
// servidores de mentira, baixa, confere a assinatura e chama o instalador ao fechar.
// O "instalador" só anota que foi chamado: o Open Office instalado não é tocado.
// Uso: npm run e2e:atualizacao
//   Cria uma chave de teste, compila o app com ela e roda. Com --sem-compilar, usa o que já compilou.
//   Precisa do Rust. A chave de verdade não é usada.
import { chromium } from "playwright-core";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const pasta = resolve("src-tauri", "target", "teste-atualizacao");
const chave = join(pasta, "teste.key");
const exe = join(pasta, "open-office.exe");
const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const ATUAL = conf.version;
const [maj, min, pat] = ATUAL.split(".").map(Number);
const MEIO = `${maj}.${min}.${pat + 1}`;
const NOVA = `${maj}.${min}.${pat + 10}`; // como texto, viria antes da MEIO
const PORTAS = [9341, 9342, 9343];
const CDP = 9344;

const cli = (...args) => execFileSync(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", ...args], { stdio: ["ignore", "ignore", "inherit"] });
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const resultados = [];
const ok = (nome, cond, detalhe = "") => { resultados.push(!!cond); console.log(`${cond ? "OK     " : "FALHOU "} ${nome}${cond ? "" : ` ${detalhe}`}`); };

// ---------- preparar ----------
mkdirSync(pasta, { recursive: true });
if (!existsSync(chave)) cli("signer", "generate", "--ci", "-p", "", "-w", chave);

const nome = (v) => `Open.Office_${v}_x64-setup.exe`;
writeFileSync(join(pasta, "instalador.rs"), `#![windows_subsystem = "windows"]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::fs::write(std::env::var("OO_MARCA").unwrap(), format!("{} {}", env!("VERSAO"), args.join(" "))).unwrap();
}
`);
for (const v of [MEIO, NOVA]) {
  const dir = join(pasta, v);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  execFileSync("rustc", [join(pasta, "instalador.rs"), "-C", "debuginfo=0", "-o", join(pasta, `i-${v}.exe`)], { env: { ...process.env, VERSAO: v } });
  copyFileSync(join(pasta, `i-${v}.exe`), join(dir, nome(v)));
  cli("signer", "sign", "-f", chave, "-p", "", "--app-version", v, join(dir, nome(v)));
}
/** O latest.json de uma versão, feito pelo mesmo programa que usamos para publicar. */
const latest = (v, porta) => {
  execFileSync(process.execPath, ["scripts/latest.mjs", join(pasta, v), v, `http://127.0.0.1:${porta}/${v}`]);
  return JSON.parse(readFileSync(join(pasta, v, "latest.json"), "utf8"));
};

if (!process.argv.includes("--sem-compilar") || !existsSync(exe)) {
  const mudar = join(pasta, "conf.json");
  writeFileSync(mudar, JSON.stringify({
    identifier: `${conf.identifier}.teste`, // não se mistura com o Open Office aberto
    plugins: { updater: { endpoints: PORTAS.map((p) => `http://127.0.0.1:${p}/latest.json`) } },
  }));
  execFileSync(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", "build", "--debug", "--no-bundle", "--config", mudar], {
    stdio: "inherit",
    env: { ...process.env, OPEN_OFFICE_UPDATER_PUB: readFileSync(`${chave}.pub`, "utf8").trim() },
  });
  cpSync(join("src-tauri", "target", "debug", "open-office.exe"), exe);
}

// ---------- os três lugares ----------
// Cada um: null (fora do ar) ou { json, estraga, cai }.
let lugares = [null, null, null];
let pedidos = [];
const servidores = PORTAS.map((porta, i) => createServer((req, res) => {
  pedidos.push(`${i}${req.url}`);
  const l = lugares[i];
  if (!l) { res.writeHead(404).end(); return; }
  if (req.url === "/latest.json") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(l.json)); return; }
  if (l.cai) { res.writeHead(500).end(); return; }
  const bytes = readFileSync(join(pasta, decodeURIComponent(req.url)));
  if (l.estraga) bytes[bytes.length - 1] ^= 1;
  res.writeHead(200, { "content-length": bytes.length }).end(bytes);
}).listen(porta, "127.0.0.1"));

/** Abre o app, espera ele terminar de procurar, fecha e diz o que aconteceu. */
async function rodar(home) {
  pedidos = [];
  const marca = join(home, "marca.txt");
  const app = spawn(exe, [], {
    env: { ...process.env, OPEN_OFFICE_HOME: home, OPEN_OFFICE_FORA_DA_TELA: "1", OPEN_OFFICE_NO_UPDATE: "", OO_MARCA: marca, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP}` },
    stdio: "ignore",
  });
  let saiu = false;
  app.on("exit", () => { saiu = true; });
  let aviso = null, conferida = null;
  try {
    let browser;
    for (let i = 0; i < 60 && !browser && !saiu; i++) {
      try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`); } catch { await esperar(500); }
    }
    if (!browser) throw new Error("o app não abriu");
    let pagina;
    for (let i = 0; i < 40 && !pagina; i++) { pagina = browser.contexts()[0].pages().find((p) => !p.url().startsWith("devtools")); if (!pagina) await esperar(250); }
    await pagina.waitForSelector(".grade");
    await pagina.waitForSelector(".atualizacao", { timeout: 6000 }).catch(() => {});
    aviso = await pagina.locator(".atualizacao").innerText({ timeout: 200 }).catch(() => null);
    const chamar = (c, a) => pagina.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [c, a]);
    conferida = await chamar("config_ler", { chave: "atualizacao_conferida" });
    await chamar("config_gravar", { chave: "bandeja", valor: "nao" }); // para fechar de vez
    await browser.close().catch(() => {});
    execFileSync("taskkill", ["/PID", String(app.pid)], { stdio: "ignore" }); // pede para fechar, como o X da janela
    for (let i = 0; i < 40 && !saiu; i++) await esperar(250);
    if (!saiu) throw new Error("o app não fechou");
    for (let i = 0; i < 12 && aviso && !existsSync(marca); i++) await esperar(250);
  } finally {
    if (!saiu) app.kill();
  }
  const instalou = existsSync(marca) ? readFileSync(marca, "utf8") : null;
  rmSync(marca, { force: true });
  return { aviso, conferida, instalou, pedidos: [...pedidos] };
}

const casas = [];
const casa = () => { const c = mkdtempSync(join(tmpdir(), "open-office-atualiza-")); casas.push(c); return c; };
const ver = (r) => JSON.stringify(r);
const igual = { version: ATUAL, platforms: {} };

try {
  let r;
  lugares = [null, { json: latest(MEIO, PORTAS[1]) }, { json: latest(NOVA, PORTAS[2]) }];
  r = await rodar(casa());
  ok("um lugar fora do ar e outro atrasado: fica com a versão mais nova", r.aviso?.includes(NOVA), ver(r));
  ok("ao fechar, chama o instalador dela", r.instalou?.startsWith(`${NOVA} `) && r.instalou.includes("/UPDATE"), ver(r));
  ok("só baixa a versão escolhida", r.pedidos.filter((p) => p.endsWith(".exe")).length === 1, ver(r));

  lugares = [{ json: latest(NOVA, PORTAS[0]), cai: true }, { json: latest(NOVA, PORTAS[1]), estraga: true }, { json: latest(NOVA, PORTAS[2]) }];
  r = await rodar(casa());
  ok("download que cai ou vem estragado: usa o próximo lugar", r.instalou?.startsWith(NOVA) && r.pedidos.filter((p) => p.endsWith(".exe")).length === 3, ver(r));

  lugares = [{ json: latest(NOVA, PORTAS[0]), estraga: true }, null, null];
  r = await rodar(casa());
  ok("arquivo estragado e nenhum outro lugar: não instala", !r.aviso && !r.instalou && r.pedidos.some((p) => p.endsWith(".exe")), ver(r));

  lugares = [{ json: { ...latest(MEIO, PORTAS[0]), version: NOVA } }, null, null];
  r = await rodar(casa());
  ok("arquivo antigo anunciado como novo: recusa", !r.aviso && !r.instalou && r.pedidos.some((p) => p.endsWith(".exe")), ver(r));

  lugares = [null, null, null];
  const mesma = casa();
  r = await rodar(mesma);
  ok("ninguém responde: não conta como conferido", !r.aviso && r.conferida === null && r.pedidos.length === 3, ver(r));
  lugares = [{ json: igual }, { json: igual }, null];
  r = await rodar(mesma);
  ok("na vez seguinte confere de novo; na mesma versão, nada a fazer", !r.aviso && !r.instalou && r.conferida !== null && r.pedidos.length === 3, ver(r));
  lugares = [null, { json: latest(NOVA, PORTAS[1]) }, null];
  r = await rodar(mesma);
  ok("menos de 6 horas depois, não pergunta outra vez", r.pedidos.length === 0 && !r.aviso, ver(r));
} catch (e) {
  ok("o teste chegou ao fim", false, String(e));
} finally {
  servidores.forEach((s) => s.close());
  await esperar(1500);
  casas.forEach((c) => rmSync(c, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }));
}

const falhas = resultados.filter((c) => !c).length;
console.log(`\n${resultados.length - falhas} de ${resultados.length} passaram`);
process.exit(falhas ? 1 : 0);

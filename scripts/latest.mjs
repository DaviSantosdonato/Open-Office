// Escreve o latest.json que o app lê para se atualizar (specs/009).
// Cada lugar tem o seu, apontando para os próprios arquivos.
// Uso: node scripts/latest.mjs PASTA VERSÃO ENDEREÇO
//   PASTA: os instaladores com o .sig de cada um; o latest.json sai nela
//   ENDEREÇO: de onde eles são baixados, sem o nome do arquivo
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const [pasta, versao, endereco] = process.argv.slice(2);
if (!endereco || !/^\d+\.\d+\.\d+$/.test(versao)) {
  console.error("Uso: node scripts/latest.mjs PASTA VERSÃO ENDEREÇO");
  process.exit(2);
}

// O instalador que também vale para quem não sabe como foi instalado vem com dois nomes.
const TIPOS = [
  [/_x64-setup\.exe$/, ["windows-x86_64-nsis", "windows-x86_64"]],
  [/_x64_[^_]+\.msi$/, ["windows-x86_64-msi"]],
  [/_amd64\.AppImage$/, ["linux-x86_64-appimage", "linux-x86_64"]],
  [/_amd64\.deb$/, ["linux-x86_64-deb"]],
  [/\.x86_64\.rpm$/, ["linux-x86_64-rpm"]],
];

const platforms = {};
for (const sig of readdirSync(pasta).filter((f) => f.endsWith(".sig"))) {
  const nome = sig.slice(0, -4);
  const tipo = TIPOS.find(([r]) => r.test(nome));
  if (!tipo) throw new Error(`não sei de que sistema é ${nome}`);
  if (!existsSync(join(pasta, nome))) throw new Error(`falta o arquivo ${nome}`);
  if (!nome.includes(versao)) throw new Error(`${nome} não é da versão ${versao}`);
  const signature = readFileSync(join(pasta, sig), "utf8").trim();
  // O app recusa assinatura sem a versão, ou com outra.
  const dentro = Buffer.from(signature, "base64").toString("utf8").match(/\tversion:([^\t\n]+)/)?.[1];
  if (dentro !== versao) throw new Error(`a assinatura de ${nome} diz versão ${dentro ?? "nenhuma"}, e não ${versao}`);
  for (const chave of tipo[1]) platforms[chave] = { signature, url: `${endereco.replace(/\/$/, "")}/${encodeURIComponent(nome)}` };
}
if (!platforms["windows-x86_64"] && !platforms["linux-x86_64"]) throw new Error("nenhum instalador assinado na pasta");

writeFileSync(join(pasta, "latest.json"), JSON.stringify({ version: versao, pub_date: new Date().toISOString(), platforms }, null, 2) + "\n");
console.log(`latest.json da ${versao}: ${Object.keys(platforms).join(", ")}`);

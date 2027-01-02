//! Atualização automática (specs/009): confere ao abrir (no máximo a cada 6 h),
//! baixa em segundo plano e instala quando o app fecha.
//!
//! As versões saem em mais de um lugar (`plugins.updater.endpoints`). O plugin fica com o
//! primeiro que responde, mesmo que outro tenha uma versão mais nova; por isso perguntamos
//! a um de cada vez e ficamos com a maior.
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Chave pública do updater. Vazia = atualização desligada (ainda não há chave de assinatura).
/// `OPEN_OFFICE_UPDATER_PUB`, na compilação, troca a chave para testar sem a de verdade.
const CHAVE: &str = match option_env!("OPEN_OFFICE_UPDATER_PUB") {
    Some(chave) => chave,
    None => include_str!("../updater.pub"),
};
const INTERVALO: i64 = 6 * 60 * 60 * 1000;

#[derive(Default)]
pub struct Pronta(pub Mutex<Option<(Update, Vec<u8>)>>);

pub fn ligada() -> bool {
    !CHAVE.trim().is_empty() && std::env::var("OPEN_OFFICE_NO_UPDATE").map_or(true, |v| v != "1")
}

pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R, tauri_plugin_updater::Config> {
    tauri_plugin_updater::Builder::new().pubkey(CHAVE.trim()).build()
}

/// Já passou o intervalo desde a última conferência? (e anota a de agora)
pub fn hora_de_conferir(ultima: Option<i64>, agora: i64) -> bool {
    ultima.is_none_or(|u| agora - u >= INTERVALO || u > agora)
}

pub fn conferir(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let agora = crate::agora();
        {
            let Some(e) = app.try_state::<crate::Estado>() else { return };
            let Ok(c) = e.banco() else { return };
            let ultima = crate::launcher::config_ler(&c, "atualizacao_conferida").ok().flatten().and_then(|v| v.parse().ok());
            if !hora_de_conferir(ultima, agora) {
                return;
            }
        }
        // Ninguém respondeu (sem internet): não conta, e tenta de novo na próxima vez que abrir.
        let Some(achadas) = procurar(&app).await else { return };
        if let Some(Ok(c)) = app.try_state::<crate::Estado>().as_ref().map(|e| e.banco()) {
            let _ = crate::launcher::config_gravar(&c, "atualizacao_conferida", &agora.to_string());
        }
        for update in achadas {
            let versao = update.version.clone();
            // Se um lugar falhar no meio ou a assinatura não bater, vale o próximo.
            let Ok(bytes) = update.download(|_, _| {}, || {}).await else { continue };
            if let Some(p) = app.try_state::<Pronta>() {
                *p.0.lock().unwrap_or_else(|e| e.into_inner()) = Some((update, bytes));
                let _ = app.emit("atualizacao-pronta", versao);
            }
            return;
        }
    });
}

fn lugares(app: &tauri::AppHandle) -> Vec<Url> {
    let lista = app.config().plugins.0.get("updater").and_then(|u| u.get("endpoints")).cloned();
    lista.and_then(|l| serde_json::from_value(l).ok()).unwrap_or_default()
}

/// O que há de mais novo que este app, da maior versão para a menor.
/// `None` se nenhum lugar respondeu.
async fn procurar(app: &tauri::AppHandle) -> Option<Vec<Update>> {
    let (mut achadas, mut respondeu) = (Vec::new(), false);
    for lugar in lugares(app) {
        let updater = app.updater_builder().timeout(Duration::from_secs(20)).endpoints(vec![lugar]).and_then(|b| b.build());
        let Ok(updater) = updater else { continue };
        if let Ok(achada) = updater.check().await {
            respondeu = true;
            achadas.extend(achada);
        }
    }
    // A ordem entre versões iguais continua a da lista.
    achadas.sort_by_key(|u| std::cmp::Reverse(numero(&u.version)));
    respondeu.then_some(achadas)
}

fn numero(versao: &str) -> Vec<u64> {
    versao.split(['.', '-', '+']).map_while(|n| n.parse().ok()).collect()
}

/// Versão já baixada esperando o app fechar.
pub fn versao_pronta(app: &tauri::AppHandle) -> Option<String> {
    let p = app.try_state::<Pronta>()?;
    let g = p.0.lock().ok()?;
    g.as_ref().map(|(u, _)| u.version.clone())
}

/// Chamado quando o app vai fechar: instala o que foi baixado.
pub fn instalar_se_pronta(app: &tauri::AppHandle) {
    if let Some(p) = app.try_state::<Pronta>() {
        if let Some((update, bytes)) = p.0.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = update.install(bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confere_no_maximo_a_cada_6_horas() {
        assert!(hora_de_conferir(None, 0));
        assert!(!hora_de_conferir(Some(1_000), 1_000 + INTERVALO - 1));
        assert!(hora_de_conferir(Some(1_000), 1_000 + INTERVALO));
        assert!(hora_de_conferir(Some(9_999_999), 0), "relógio voltou: confere");
    }

    #[test]
    fn compara_versoes_como_numeros() {
        assert!(numero("0.12.10") > numero("0.12.9"));
        assert!(numero("1.0.0") > numero("0.99.99"));
        assert_eq!(numero("0.13.0-beta"), [0, 13, 0]);
    }

    #[test]
    fn procura_no_github_e_no_gitlab_com_a_versao_assinada() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = &conf["plugins"]["updater"];
        let lugares: Vec<Url> = serde_json::from_value(updater["endpoints"].clone()).unwrap();
        assert!(lugares.iter().all(|u| u.scheme() == "https" && u.path().ends_with("/latest.json")));
        assert!(lugares.iter().any(|u| u.host_str() == Some("gitlab.com")));
        assert_eq!(updater["requireSignedVersion"], true);
    }
}
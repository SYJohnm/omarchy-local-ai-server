//! What each setting does, in the words the Omarchy panel uses where the flag is the
//! same one. A row that can be changed should say what changing it costs; the ones
//! whose name is already the whole story have nothing here.

/// The line shown when the pointer rests on a row, if there is one worth showing.
pub fn for_key(key: &str) -> Option<&'static str> {
    Some(match key {
        // --- llama.cpp and models.ini, as Panel.qml words them ---
        "ctx-size" => "The context window in tokens, shared across every slot. 0 uses the model's own trained context.",
        "n-gpu-layers" => "How many layers to offload to the GPU. -1 offloads every layer the backend can fit; 0 keeps the whole model on CPU.",
        "n-cpu-moe" => "Keep the first N layers' experts in system RAM. Raise it when the card runs out, lower it while VRAM allows: lower is faster.",
        "cpu-moe" => "Keep every layer's experts in system RAM, whatever the card has room for.",
        "cache-type-k" | "cache-type-v" => "Quantisation of the K and V caches. Lower than f16 trades some accuracy for less VRAM per token of context.",
        "batch-size" | "ubatch-size" => "Tokens processed per prompt-eval pass and per physical GPU batch. Higher trades VRAM for faster prompt processing.",
        "flash-attn" => "Fused attention kernel. Faster and lighter on VRAM; auto leaves the backend to decide, off falls back to the unfused path.",
        "no-reasoning-preserve" => "Drop the thinking trace from the history rather than carrying it through every turn.",
        "reasoning-format" => "How a reply's thinking is handed back: deepseek separates it from the answer.",
        "kv-unified" => "One KV buffer shared by every slot instead of one each.",
        "load-mode" => "How the weights are read: mlock pins them in RAM, none leaves it to the page cache. Pinning a file larger than RAM cannot work.",
        "parallel" => "Requests served at once. Each slot takes its own share of the context.",
        "jinja" => "Use the model's own chat template from the GGUF rather than a built-in one.",
        "no-repack" => "Leave the weights in the layout the file has, rather than repacking them for this CPU at load.",
        "lora" => "A LoRA adapter applied at load, without requantising the model. It must be made for this exact base, and llama.cpp says nothing either way: a mismatched one simply does nothing.",

        // --- RustingStrata's preset ---
        "ctx" => "Context length in tokens, which is also the size of the KV cache. 100k of q8 cache is about a gigabyte.",
        "kv" => "KV cache format: f16, q8 for half the memory, q4 for a quarter, q2 for very long contexts. Lower leaves more room for experts.",
        "gpu" => "Run on the card, with the experts that do not fit running on the CPU at the same time.",
        "chunk" => "Prefill chunk in tokens. Calibration measures this one; changing it by hand overrides what it found.",
        "mtp" => "Multi-token prediction drafts. Calibration measures this one.",
        "short" => "Below this many tokens a prompt takes the short path. Calibration measures this one.",
        "threads" => "CPU threads for the experts that did not fit on the card. Only the cores that do the work: on this machine the performance ones.",
        "alias" => "The name the server answers to, and the name a harness will ask for.",
        "cache-ram" => "Host memory kept for conversations pushed out of the cache, so a request that comes back is not read again from scratch.",
        "vram-margin" => "VRAM left free after the experts are placed. Raise it if the display stutters while the model runs.",
        "temp" => "Sampling temperature. 0 is greedy: the same prompt gives the same reply.",
        "top_p" | "top-p" => "Keep the most likely tokens up to this share of the probability mass.",
        "top_k" | "top-k" => "Sample only from this many of the most likely tokens.",
        "min_p" | "min-p" => "Drop tokens below this share of the best one's probability.",
        "presence_penalty" | "presence-penalty" => "Pushes the model off tokens it has already used. Qwen recommends 1.5 against loops.",
        "repeat-penalty" => "Pushes the model off repeating itself. 1.0 is off.",

        // --- the panel's own ---
        "preset_dir" => "Where strata-<name>.toml presets are read and written, and where models.ini is looked for.",
        "llama_dirs" => "Folders holding llama.cpp checkouts. Every subfolder with a llama-server.exe in it becomes a build to choose from.",
        "model_dirs" => "Folders scanned for .gguf files. Empty means they are guessed from where the presets already point.",
        "forks" => "Binaries named one by one, for builds that live nowhere in particular.",
        "port" => "Where the chat server listens. Anything speaking the OpenAI API can be pointed at it.",
        "prompt_cache" | "prompt cache" => "Keep the conversation across a restart, so it is not read again from scratch: strata caches it itself, llama.cpp has its slot written out at a stop.",
        "accent" => "system follows the Windows accent colour; #rrggbb forces one.",
        "theme" => "system follows light or dark mode in Windows.",
        "sysone_port" => "Where the decision model listens, which must not be the chat server's port.",
        "sysone_threads" => "CPU threads for the decision model. Empty leaves it to the build.",
        "build" => "Which binary runs this. Builds differ in what they support: an older one may not know a recent model's architecture.",
        "layers" => "Where the decision model runs. cpu keeps it off the card entirely, which is what you want when the chat model has taken the VRAM.",
        _ => return None,
    })
}

/// A row knows itself by its id, which is the setting's key; the label on it is for
/// reading, not for looking things up. The prefixes are the ones the ids carry.
pub fn for_row(id: &str, label: &str) -> Option<&'static str> {
    let bare = id
        .strip_prefix("ini-")
        .or_else(|| id.strip_prefix("dec-"))
        .unwrap_or(id);
    for_key(bare).or_else(|| for_key(label)).or_else(|| match bare {
        "ngl" => for_key("layers"),
        "startstop" => None,
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_keys_a_preset_really_has_are_explained() {
        // what a RustingStrata preset and a models.ini section actually contain
        for key in [
            "ctx", "kv", "gpu", "threads", "alias", "temp", "top_p", "top_k", "min_p",
            "presence_penalty", "chunk", "mtp", "short", "ctx-size", "n-gpu-layers",
            "cache-type-k", "flash-attn", "n-cpu-moe",
        ] {
            assert!(for_key(key).is_some(), "{key} has nothing to say for itself");
        }
        assert_eq!(for_key("model"), None);
        assert_eq!(for_key("something-new"), None);
    }

    #[test]
    fn a_row_is_matched_by_its_id_whatever_its_label_says() {
        // the Tuning rows call themselves "context" and "kv cache"
        assert!(for_row("ctx", "context").is_some());
        assert!(for_row("kv", "kv cache").is_some());
        // the decision page prefixes its ids
        assert_eq!(for_row("dec-ngl", "layers"), for_key("layers"));
        assert_eq!(for_row("dec-build", "build"), for_key("build"));
        // a models.ini row
        assert_eq!(for_row("ini-ctx-size", "ctx-size"), for_key("ctx-size"));
        assert_eq!(for_row("nothing", "nothing"), None);
    }

    #[test]
    fn every_line_is_a_sentence_that_fits_a_tooltip() {
        for key in ["ctx", "kv", "n-cpu-moe", "layers", "build"] {
            let t = for_key(key).unwrap();
            assert!(t.ends_with('.'), "{key}: not a sentence");
            assert!(t.len() < 200, "{key}: too long to read at a glance");
        }
    }
}

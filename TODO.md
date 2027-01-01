# TODO — audit fixes

> **État réel au 2026-11-07.** Deux choses différentes portent le nom « router »
> et la section ci-dessous ne parlait que de la première :
>
> 1. **Le relais Python de ce widget** (`router/relay.py`, `Router.js`,
>    l'unité `*-llamacpp-router.service`) — **retiré**, comme décrit plus bas.
> 2. **Le router natif de llama-server** (`--models-preset` + `models.ini`) —
>    **revenu et actif** : c'est le bouton « Router: ON/OFF » de la page Server
>    (llama.cpp seulement, modifiable serveur arrêté), piloté par `routerMode`
>    et `ModelsIni.js`. Le cache de prompt est désactivé dans ce mode.
>
> Autrement dit, « le relais est retiré » reste vrai, mais « le panneau ne lance
> qu'un llama-server direct » ne l'est plus. README.md décrit les deux modes.

## Strata (Niko1221) — ajouté (2026-12-11)

Troisième moteur, distinct de RustingStrata et PolyStrata : la CLI upstream
s'installe par utilisateur (`~/.local/bin/strata`) et sert un **run config** à
la fois. Backend `strata` :

- [x] **Modèles = run configs installés**, listés par `strata models list
      --installed --json` (`models[].source_config`), pas par un scan de GGUFs.
- [x] **Lancement** : `strata serve --profile <config> --host --port`, vérifié
      par `serve --plan` sur le config de cette machine (même `model_name` que
      `/health`). Le run config porte moteur, packs, tokenizer et réglages ;
      la page Tuning ne garde donc que les variables d'environnement (les lignes
      Context et Model alias y sont masquées, `strata serve` n'a pas de flag
      pour elles).
- [x] **Débit en direct** depuis le JSON `GET /metrics` : `live.state`
      (`reading`/`generating`/`idle`), `tok_s`, `prefill_tok_s_mean`,
      `prompt_read`/`prompt_total`. Pas de `/slots` utile.
- [x] **Adoption** du serveur `strata launch` déjà sur 8080, reconnu par
      `service: "strata"` dans `/health` ; le modèle rapporté sélectionne le
      run config correspondant. Stop : `strata launch --stop` puis
      `fuser -k -TERM <port>/tcp`. C'est le seul serveur adopté que le panneau
      peut arrêter.
- [ ] **Non testé de bout en bout dans le panneau** : le stop d'un serveur
      adopté et le redémarrage (le serveur de la machine a seulement été arrêté
      et relancé à la main via `strata launch`). À vérifier au premier usage.

## Basalt (jesdga95) — ajouté (2026-12-30)

Quatrième moteur, dérivé de PolyStrata : un pack `.basalt` (denses + experts +
vision tower dans un seul fichier), servi par `basalt serve --config`. Backend
`basalt` :

- [x] **Modèles = packs `.basalt`** scannés dans `~/models-local/basalt` (et
      `~/models/basalt`), avec le `.gguf` compagnon pour la tokenisation.
      Les `.gguf` seuls sont grisés dans le sélecteur : `basalt serve` ne les
      lance pas.
- [x] **Lancement** : le plugin écrit un run config `basalt.json` dans le state
      directory (pack, alias, `kv int8`, `drafter mtp`, `ple-io direct`,
      `vision dynamic`, `max-context`, `gpu 0`, port) puis
      `bin/basalt serve --config <fichier>`. Pas de `--threads` : le moteur
      n'a pas ce flag, une clé inconnue arrête le start.
- [x] **Débit en direct** depuis le JSON `GET /metrics` : même forme que
      Strata (`live.state`, `tok_s`, `prefill_tok_s_mean`, `prompt_read`).
- [x] **Adoption** du serveur déjà lancé, reconnu par `service: "basalt"`
      dans `/health`.
- [x] **Images** : `vision dynamic` est écrit dans le run config (la vision
      tower du pack lit les images en empruntant des slots de l'expert cache) ;
      le contrôle mmproj GGUF est masqué pour ce backend.
- [ ] **Non testé de bout en bout dans le panneau** : le serveur de la machine
      tourne lancé à la main (script + config écrits à la main) ; le lancement
      via le plugin, le stop et l'adoption restent à vérifier au premier usage.
- [x] **Instances supplémentaires sur Strata** : `supportsMultiple` et
      `EXTRA_ENGINES` incluent désormais `strata`. Une instance sur ce moteur
      est lancée par `strata serve --profile <son run config>` (exec nu, sans
      marqueur, comme le serveur principal), son sélecteur liste les run
      configs installés (`strata models list`, scanné à la demande si le
      backend principal n'est pas Strata), et sa page Tuning ne garde que les
      variables d'environnement.
- [ ] **Liste de modèles d'une instance llama.cpp sous le backend Strata** :
      elle suit le backend principal, donc voit des run configs au lieu des
      GGUFs. À faire si le besoin arrive : un scan GGUF parallèle.
- [ ] **Débit en direct d'une instance Strata** : le poll par instance lit
      `/slots` ; la chaîne `/metrics` n'existe que pour le serveur principal.
      L'instance démarre, s'arrête et se surveille quand même.
- [ ] `context_tokens` est `null` dans `models list` sur cette machine : la
      description du modèle retombe sur le chemin du run config.

## RustingStrata et PolyStrata — ajoutés (2026-11-28)

Deux backends à part entière, vérifiés sur la machine : RustingStrata sert une
requête avec l'argv que produit `Backends.rustingStrataLaunchArgs`, PolyStrata
avec le run-config et le script que produit `buildBackendScript` (pic 9,7 Go
sous plafond 12 Go). Ce qui reste ouvert :

- [ ] **Débit en direct.** RustingStrata n'a pas de `GET /slots` et ne journalise
      aucune ligne de timing : `metricsMode: "none"`, la barre montre l'état et
      pas de t/s. Son `/metrics` Prometheus porte pourtant tout
      (`strata_completion_tokens_total`, `strata_busy`, `strata_expert_hits_total`) :
      un troisième lecteur de métriques, qui échantillonne ces compteurs, donnerait
      un vrai taux de décodage. PolyStrata : `/slots` porte `is_processing` (donc
      occupé/libre et le drain au redémarrage marchent) mais pas `next_token`,
      donc pas de taux non plus.
- [ ] **Cache de prompt.** Les deux ont `POST /slots/{id}?action=save|restore`,
      mais `slot_kv.py` énumère les slots par `GET /slots`, que RustingStrata n'a
      pas ; côté PolyStrata la clé `slot_save_path` du run-config n'est pas encore
      écrite. D'où `slotKv` absent des deux.
- [ ] **Marqueur de processus.** PolyStrata est lancé par un `exec` nu : renommer
      `argv[0]` vide `sys.executable` et son front ne retrouve plus son venv. Sans
      systemd-run, le repli `pgrep`/`pkill` par marqueur ne le voit donc pas.
- [ ] **Pas de ligne dédiée** pour `--lock-experts`, `--vram-margin` /
      `--vram-reserve-mib`, `--think`, `--mtp`, `--kv-resident` : ils passent par
      la ligne « Paste args », stockée par modèle comme le reste.
- [x] ~~`models.ini` ne portait que les profils `llamacpp::`~~ — le fichier
      porte maintenant une section par backend dont le modèle est un fichier
      (`[models.rustingstrata."/chemin"]`, `[models.systemone."/chemin"]`), donc
      une édition à la main atteint le bon profil. ollama reste dehors : son
      réglage est de l'environnement et son modèle un tag, pas un chemin.
- [x] ~~Deux champs pour l'alias~~ — `alias` (inventé par `models.ini`, dérivé
      du nom de fichier) et `modelAlias` (la ligne du panneau) ne se parlaient
      pas : le lancement direct lisait l'un, le mode routeur l'autre. Un seul
      champ maintenant, `model_alias`, et l'ancienne clé y est migrée sauf
      quand elle ne répète que le nom dérivé. Vérifié sur les profils de cette
      machine : aucun identifiant de modèle ne change en mode routeur.
- [ ] **Pas de catalogue de paramètres** pour ces deux backends : `Params.parse`
      ne connaît que l'aide de `llama-server` et les variables d'ollama, donc le
      sélecteur « ajouter un paramètre » est vide chez eux (volontaire).
- [ ] Non essayé : `rustingstrata calibrate`, la vision sur ces moteurs, un
      fichier plus petit (UD-Q3_K_M), et RustingStrata avec `--k`/`--v` sur GPU
      (acceptés en CPU, mais `--kv` est documenté « GPU »).

## Retirement du relais Python — étapes 1 à 4 terminées (2026-11-05)

Fait, d'après PLAN.md : le panneau ne lance plus de relais Python intermédiaire.
(Le router *natif* de llama-server, lui, est un mode à part — voir l'encadré.)

- [x] `routerMode`/`directLaunch`/`routerDesired` supprimés ; start/stop/
      switch/restart sans branche relais ; `maybeAutoResume`/autoResumeTimer
      avec lui.
- [x] `Router.js` et tests relais supprimés du chargement ; `settings.json`
      n'écrit/lit plus `routerDesired` (clé ignorée si déjà présente).
- [x] Sweep de migration : Start/Stop retirent aussi l'ancienne unité
      `*-llamacpp-router.service` ; lancement avec
      `--property=Restart=on-failure` (l'unité directe survit à un crash).
- [x] Ancienne unité relais stoppée et supprimée de `~/.config/systemd/user/`.
- [x] Dossiers `router/` et `spike/` supprimés du dépôt.
- [x] Documentation et README mis à jour pour le mode direct persistant.
- [x] Extraction du `slot` dans `parseTimingLine` et `parsePromptProgressLine` (Model.js).
- [x] Indexation par instance supportée dans `Backends.unitName` et `Backends.procMarker`.
- [x] Tests verts (135), `omarchy plugin validate .` passe sans erreur.
- [x] Étape 6 du plan : multi-instances complet dans l'UI (`instanceCount`, défaut 1),
      load/unload par ligne, fork par instance, stats agrégées de l'icône de barre.
      `Instances.js` (pur, testé) + `InstanceRunner` par index > 0 ; l'index 0
      reste le serveur géré par les propriétés du panel (cycle restart, logs,
      hooks, cache KV).
- [x] System One devient un compagnon : tourne en parallèle du serveur de chat,
      sur son propre port (réservé dans l'allocation des instances) et son
      propre build — un fork ancien pour le chat, llama.cpp à jour pour les
      modèles de décision. Plus un choix de backend.
- [ ] Reste de l'étape 6 : la carte de survol (`PopupCard`) montre encore les
      seules métriques de l'index 0 — une ligne par instance (modèle, fork,
      port, t/s, pp%) reste à faire.
- [ ] Rien ne retire le profil d'un modèle qui n'existe plus : il reste dans
      `profiles`/`models.ini` et donc dans le preset du routeur. Inoffensif
      (llama-server enregistre la section et n'échoue qu'à la demande), mais
      c'est ce qui avait laissé 6 entrées fantômes `Q4-K-M`/`Q8-0` chez un
      utilisateur. Pas de balayage automatique : les modèles vivent souvent
      sur un disque amovible (`/run/media/...`) et un disque démonté ferait
      disparaître tous les profils — il faudrait une action manuelle, avec le
      même garde-fou que le balayage des caches (`slotKeepProbed`).
- [ ] Un `.tmp` de slot abandonné (instance détruite pendant une sauvegarde)
      n'est balayé par rien : `Model.slotFilePrefix` n'accepte que
      `*.slot<N>.bin`.
- [ ] i18n : le plugin n'a pas de `i18n/` et n'utilise pas `Commons.Translations`
      (Omarchy tourne en 50 langues, cf. le guide des plugins). ~200 chaînes à
      extraire en clés — chantier à part.

Working checklist for the 20 findings in the 3.3.0 audit. Each item is done when
the code is changed and the test suite still passes.

## Must fix

- [x] **1. Finish System One.** Wire settings (`setWidgetSetting`), the model
      scan (reuse the main scan when the directory is blank), the binary
      fallback (`activeSystemoneBinary`), `launchModel`, persistence, and add
      `systemone` to `installedBackends`.
- [x] **2. `systemoneLaunchArgs`.** Append `extraPieces` once, not once per
      piece. Remove `envPrefix` from argv; the caller prepends it as a shell
      prefix like the llama.cpp branch.
- [x] **3. Stop during startup.** Treat `root.starting` as a reason to run
      `finishStop()` so the unit is actually stopped.
- [x] **4. Unsupported-flag feature.** Emit `flags` from `llama_builds.py`;
      delete `Backends_flags.js` and the nonsense triple loop in
      `rowHasIgnoredFlag`. Keep the ⚠ row working.

## Should fix

- [x] **5. KV cache collision.** Add a short hash of the full model path to
      `slotPrefix`; update the test.
- [x] **6. Stop hang.** Put an overall deadline on `slot_kv.py` save/restore
      instead of 120 s/300 s per slot.
- [x] **7. Restart on change.** Support ollama (compare a launch hash) and
      System One; skip the `/slots` drain wait for log-mode backends.
- [x] **8. `OLLAMA_MODELS`.** Do not pass the GGUF `modelsDir` to ollama unless
      it is an ollama store; otherwise use the resolved store.
- [x] **9. ollama extra args.** Name unknown ollama parameter rows in a visible
      warning instead of letting `envPrefix` drop them silently.
- [x] **10. Unbounded scan.** Add a max depth to `refreshModels`, align the
      Settings count, and keep the two consistent.
- [x] **11. GGUF string cap.** Cap `read_str` at 1 MiB and seek past the rest;
      add a test.
- [x] **12. Search results.** Cap the flat search result list (or virtualize)
      so 1,000+ matches do not instantiate 1,000 delegates.
- [x] **13. Log model.** Use a `ListModel` with append/remove instead of
      replacing the 400-line array on every line.
- [x] **14. Untested risky logic.** Add tests for `systemoneLaunchArgs`, the
      model tree, the GGUF cap, and the ollama digest check.
- [x] **15. Autosave I/O.** Raise the debounce so continuous agent use does not
      rewrite the whole KV cache every 25 s.
- [x] **16. Non-systemd adoption.** Detect ownership with the process marker
      when `systemd-run` is unavailable, so Stop stays enabled.

## Nice to have

- [x] **17. Dead code and stale docs.** Delete `Backends_flags.js`,
      `stopCommand`, `systemoneUrl`, the duplicate `script =` line, the unused
      `cmd` build, the always-true `surviveRestart` branch, and `PLAN.md`.
      Rename `SYSTEONE` to `SYSTEMONE`.
- [x] **18. Slot save race.** Wait for an in-flight autosave before the stop
      save (or use a unique temporary suffix).
- [x] **19. Settings flush.** Flush settings in `Component.onDestruction` so a
      quick shell restart does not lose the last edit.
- [x] **20. Ollama digest.** Validate `sha256:<64 hex>` before joining the blob
      path.

## Follow-up audit (fixed)

- [x] **1. Stop on an external server.** `stopServer()` runs even when
      `canStop` is false; guard it and do not fire the `stopped` hook.
- [x] **2. System One overrides.** Pass `propOverridden` to
      `systemoneLaunchArgs` in both call sites.
- [x] **3. Debug logging.** Delete the per-key `console.log` in `NumField`.
- [x] **4. Rescan on open.** Reuse the last model scan instead of walking and
      probing the library on every panel open.
- [x] **5. Stale scan results.** Tag scans and ignore callbacks from an older
      backend/scan.
- [x] **6. Stuck `scanning`.** Clear it on the no-model-folders early return.
- [x] **7. Search cost.** Cache the flat file list; do not rebuild it on every
      keystroke.
- [x] **8. IPv6 loopback.** Do not warn for `[::1]`.
- [x] **9. Tree counts.** Count while labelling instead of one walk per folder.
- [x] **10. System One binary.** Probe it and offer Restart when it changes.
- [x] **11. Build probe.** Shorter timeout, candidates described in parallel.
- [x] **12. Stop logic tests.** Extract the stop decision into a pure helper and
      test it.
- [x] **13. Hook models.** Send every model on every backend, as the README
      promises.
- [x] **14. Flag backstop.** Do not treat an argv value as an emitted flag.
- [x] **15. Dead exports.** Remove exports nothing calls.
- [x] **16. French comments.** Remove the leftover step notes.
- [x] **17. `inferType`.** Compute once per parameter.
- [x] **18. `cacheRamMb`.** Remove the dead plumbing.

## System One in the main UI (done)

- [x] **Model page.** Lists and selects the active backend's model; System One
      uses its own directory when one is configured.
- [x] **Profiles.** Keyed by the model the server launches, not the chat model;
      a profile left under the old key is moved over on load.
- [x] **Scanning.** A separate System One model directory is scanned on open and
      on backend switch, and the page shows its own scanning state.

## Tuning page fixes (done)

- [x] **Row removal.** The added-parameter row's hover area sat above its ✕ and
      swallowed the click; it sits below now, like every built-in row.
- [x] **Flags per model.** Profiles key on the model the backend launches, so
      each model keeps its own values and an untouched model loads the
      defaults; profiles left under the old key are rekeyed on load.

## External MTP drafts (done)

- [x] **Not models.** A GGUF named after its draft (`*mtp*`) is split out of the
      scan and mapped by directory, like an mmproj file.
- [x] **Automatic.** The draft is passed with `--model-draft` and the spec type
      is set to `draft-mtp` when the model has no choice of its own.

## Done when

- `node --test tests/*.test.js` passes.
- `omarchy plugin validate .` passes.
- The server still starts, stops, restarts and restores its cache.
- The README matches the code (System One works; flag dropping works).

## Native router integration — service (in progress)

- [x] **Sleep is out of the design.** No `--sleep-idle-seconds`; the relay owns
      idle unload so it can save prompt-cache slots first.
- [x] **Pure repair planner** (`Service.js`, tested): missing/stale unit →
      write + daemon-reload, failed → reset-failed, unhealthy active → restart,
      start/stop to match the desired state, enable/disable for persistent
      units, and `activating` is left alone.
- [ ] **Wire the planner into the relay lifecycle.** Panel observes
      `LoadState/ActiveState/UnitFileState` + endpoint health, applies the
      plan, and reports the repaired state.

## Native router wiring (in progress)

- [x] `Router.js` builds the relay JSON from the scanned catalogue and the
      selected model's tuned argv (per-build grouping, ports, env, unit).
- [x] `router/relay.py` owns the public port, writes per-build INI presets,
      keeps one router per build and switches builds with drain.
- [x] Panel lifecycle: persistent `*-router.service`, start/stop/restart,
      adoption, journal, health, `repair` IPC, stale unit cleanup.
- [x] Tests: `Router.js` (6), `Service.js` (10), relay end-to-end (4).
- [x] Every model's profile is rendered into its preset; the selected model
      is no longer special.
- [x] Profiles are stored per model × build, with the common model profile as
      the shared fallback (`Profiles.resolveFor`).
- [x] Prompt cache through the relay: save before stop/build switch, restore
      once on the model's first request; `KillMode=mixed` so the relay can
      save before systemd tears the router down.
- [x] Real multi-build switch validated: upstream LFM3 ↔ turboquant Qwen3.5,
      two routers, distinct presets, slot save/restore across the switch.
- [x] Router flags are filtered per build (turboquant 0.6 rejects
      `--models-memory-margin`), and every GET (props/metrics/slots) is
      passive so the panel's polls cannot drag the relay back to a build.
- [ ] Per-build env from profiles — deliberately global for now.
- [x] `Service.plan()` is wired to observed `LoadState/ActiveState/UnitFileState`
      and health; desired running state is persisted as `routerDesired`.

## Passe design / QoL (2026-11-07)

- [x] **Marque de barre.** `BAR_ICON` passe de « AI » à un glyphe Nerd Font
      serveur (U+F233) : `WidgetButton.isIconGlyph` lui donne la fente d'icône
      de la barre, donc la marque s'aligne enfin sur les autres widgets.
- [x] **Point de statut.** Un point sur la marque distingue arrêté / démarrage /
      actif-au-repos, invisible dès qu'un débit s'affiche (le chiffre le dit
      déjà). Règle l'ambiguïté « `AI` = arrêté ou lancé mais inactif ? ».
- [x] **Largeur de barre stable.** `TextMetrics` mesure le plus long relevé
      possible ; le bouton tient cette largeur tant qu'un chiffre s'affiche, donc
      la barre ne respire plus à chaque token.
- [x] **Découvrabilité du clic droit.** La carte de survol rappelle ce que font
      clic et clic droit, au lieu de ne l'écrire que dans le README.
- [x] **Changement de backend à chaud.** Le picker n'est plus désactivé pendant
      l'exécution : `requestBackend` arrête le serveur courant (donc la bonne
      unité, cache sauvegardé), bascule le backend une fois l'arrêt terminé, puis
      démarre dès que le nouveau backend a un modèle (`maybeAutoStartSwitched`).
- [x] **Re-run setup.** Action dans Settings ; l'appel IPC du README n'était pas
      découvrable.
- [x] **Ménage du cache de prompt.** Settings affiche la taille occupée et
      propose de supprimer les slots orphelins. Logique pure et testée
      (`Model.slotOrphans`, 10 tests) ; l'offre n'apparaît qu'avec un catalogue
      non vide, et seuls les fichiers nommés sont supprimés.
- [x] **Docs réconciliées** avec le retour du router natif (README, TODO,
      manifest).
- [x] Sparkline : branche `if/else` identique supprimée.

## Démarrage auto + lisibilité des débits (2026-11-07)

- [x] **Start on login.** Bascule sur la page Server (`startOnLogin`, persistée
      dans `settings.json`). Le widget démarre son propre serveur — pas une
      unité systemd séparée, qui deviendrait obsolète dès que le tuning, le
      modèle ou le build change. En mode router, démarre le router.
- [x] **Déclenchement sans polling.** `autoStartReady` est un binding sur toutes
      les conditions (settings, sondes capacités/builds, binaire résolu, modèle
      si nécessaire) ; `onAutoStartReadyChanged` arme un timer de 3 s.
- [x] **Un seul tir par session** (`autoStartDone`) : un Stop manuel n'est pas
      défait par un changement ultérieur d'une des entrées.
- [x] **Garde anti-écrasement.** `adoptProbed` attend la réponse de la sonde
      d'adoption, puis `systemctl --user is-active` tranche avant de lancer :
      un serveur déjà debout mais encore en chargement ne répond pas à
      `/health`, et démarrer là-dessus balayait l'unité et jetait un
      chargement presque terminé.
- [x] **Carte de survol.** Le débit du prompt et sa progression s'affichent
      désormais **ensemble** (nombre + barre de progression animée) ; avant,
      l'un chassait l'autre. Légende ajoutée au sparkline, qui ne trace que la
      génération.

### Reste de cette passe

- [ ] **Découper `Panel.qml` (≈8 900 lignes).** Les trois pages
      (`currentPage === 0/1/2`) sont les candidats évidents à
      `ServerPage.qml` / `ModelPage.qml` / `TuningPage.qml`. Non fait ici :
      un fichier QML séparé perd l'accès à `root.*` et aux `component` inline,
      ce qui impose de recâbler des milliers de lignes — à faire page par page,
      en rechargeant le shell entre chaque, pas d'un bloc.
- [ ] **`routerMode` est écrit à deux endroits.** `setWidgetSetting("routerMode",…)`
      l'écrit dans `shell.json`, où *rien* ne le relit (la clé est absente du
      schéma du manifest) ; la valeur qui fait foi est celle de
      `settings.json` (lue dans `loadSettings`). Choisir une seule source.
- [ ] **`PLAN.md` existe encore** alors que le point 17 plus bas le déclare
      supprimé.

## Remaining for the release

- [x] Auto-resume a `routerDesired=true` service after a shell restart.
- [x] Router-mode indicator + explicit fallback to the direct launcher.
- [ ] Merge `feat/native-router` into `main`; decide the `origin/main` force-push.

#!/usr/bin/env bb

;; Entry point of the Claude Code mod, hooks/claude/register.ts: one process
;; per event. Reads {"kind": "prompt" | "spawn" | "edit" | "shell", "input":
;; {...}} from stdin, where input carries what the selection reads: session_id
;; and agent_id, the state key; prompt, the prompt or a subagent's task, with
;; spawn_id; tool_name and tool_input, the latter holding the edited file's
;; path key alone; tool_use_id, which tells two tool calls with the same
;; input apart in the event id, the hash of the whole input; and
;; in_context_frames, the heads of the Rule Fairy frames the mod found in
;; the conversation. The mod prints {"context": [...]}: the context entries
;; the mod attaches after the prompt or the tool result, or appends to a
;; subagent's task, none when nothing is due. A prompt and a subagent's task
;; at spawn select by keyword and alwaysApply, an edit by the edited path's
;; globs, a shell command by the globs of the paths it changed, the last two
;; with every alwaysApply rule as well, so after a compaction the always-on
;; rules return with the next event of any kind; the delivery is
;; rule-common/deliver!.

(require '[rule-fairy.rules :as rules]
         '[cheshire.core :as json]
         '[clojure.java.io :as io]
         '[clojure.string :as str])

(load-file (str (io/file (.getParentFile (.getAbsoluteFile (io/file *file*)))
                         "common.bb")))

(defn- injected-lines [rule-names]
  (str/join "\n" (map #(str "[rule-fairy injected: " % "]") rule-names)))

(defn- prompt-selection [prompt]
  (fn []
    (let [matches (rule-common/rules-for-prompt prompt)
          matches-by-rule (into {} (map (juxt :rule identity)) matches)]
      {:matching-rules (map :rule matches)
       :prefix-fn (fn [rule-names]
                    (str/join "\n"
                              (cons (injected-lines rule-names)
                                    (rules/prompt-match-reasons
                                     (map matches-by-rule rule-names)))))})))

(defn- edit-selection [rel-path]
  (fn []
    (let [glob-rules (vec (rule-common/rules-for-path rel-path))
          glob? (set glob-rules)
          always-on (vec (rule-common/always-on-rules))
          always-on? (set always-on)]
      {:matching-rules (distinct (concat glob-rules always-on))
       :prefix-fn (fn [rule-names]
                    (str/join "\n"
                              (remove nil?
                                      [(injected-lines rule-names)
                                       (when (some glob? rule-names)
                                         (str "[rule-fairy matched: glob on " rel-path "]"))
                                       (rules/always-on-reason (filter always-on? rule-names))])))})))

(defn- shell-selection [session-id]
  (fn []
    (let [paths (rule-common/shell-changes! session-id)
          paths-with-rules (vec (for [path paths
                                      :let [rules (doall (rule-common/rules-for-path path))]
                                      :when (seq rules)]
                                  [path rules]))
          always-on (vec (rule-common/always-on-rules))
          always-on? (set always-on)]
      {:matching-rules (distinct (concat (mapcat second paths-with-rules) always-on))
       :paths paths
       :prefix-fn (fn [rule-names]
                    (let [injected (set rule-names)
                          paths (keep (fn [[path rules]] (when (some injected rules) path))
                                      paths-with-rules)]
                      (rules/post-edit-prefix rule-names paths
                                              {:shell? true
                                               :always-on (filter always-on? rule-names)})))})))

(defn- selection
  "The event's selection, or nil when it delivers nothing: a prompt without
  text, an edit naming no file, a shell command while the shell check is
  off."
  [kind {:keys [prompt tool_input] :as input}]
  (let [state-id (rule-common/state-id input)]
    (case kind
      "prompt" (when prompt
                 (when (rule-common/shell-hook-enabled?)
                   (rule-common/ensure-shell-marker! state-id))
                 (prompt-selection prompt))
      "spawn" (when prompt
                (prompt-selection prompt))
      "edit" (when-let [file-path (or (:file_path tool_input)
                                      (:notebook_path tool_input)
                                      (:path tool_input))]
               (edit-selection (rule-common/get-relative-path file-path)))
      "shell" (when (rule-common/shell-hook-enabled?)
                (shell-selection state-id)))))

(let [input-str (slurp *in*)]
  (when-not (str/blank? input-str)
    (let [{:keys [kind input]} (json/parse-string input-str true)
          selection-fn (when (:session_id input) (selection kind input))
          context (when selection-fn
                    (:context (rule-common/deliver!
                               {:session-id (rule-common/state-id input)
                                :event-id (rule-common/event-id (keyword kind) input-str)
                                :selection-fn selection-fn
                                :in-context-frames (vec (:in_context_frames input))})))]
      (println (json/generate-string {:context (vec context)})))))

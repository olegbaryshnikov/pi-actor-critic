export const FINISH_TASK_TOOL_NAME = "finish_task";

export const SUPPORTED_LOCALES = [
	"en",
	"ru",
	"zh-CN",
	"es",
	"pt",
	"fr",
	"de",
	"ja",
	"ko",
	"ar",
	"hi",
] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export interface LocalePromptsSubset {
	readonly taskHeader: string;
	readonly outputHeader: string;
	readonly clarificationHeader: string;
	readonly criticTask: string;
	readonly userQueryHeader: string;
	readonly formulateTask: string;
	readonly critiqueHeader: string;
}

export interface LocaleMessages extends LocalePromptsSubset {
	readonly languageLabel: string;
	readonly clarityInstruction: string;
	readonly formulateFollowup: string;
	readonly emptyOutputPlaceholder: string;
	readonly taskFinishedNote: string;
	readonly respondInLanguage: string;
	readonly actorFacingLanguageTemplate: string;
	readonly mixedLanguageTemplate: string;
}

const CLARITY_EN = "Keep it clear, but simplify as possible.";
const CLARITY_RU = "Пиши ясно, но максимально просто.";
const CLARITY_ZH_CN = "保持表达清晰，但尽量简洁。";
const CLARITY_ES = "Mantenlo claro, pero simplifica tanto como sea posible.";
const CLARITY_PT = "Mantenha a clareza, mas simplifique o máximo possível.";
const CLARITY_FR = "Reste clair, mais simplifie autant que possible.";
const CLARITY_DE = "Formuliere klar, aber vereinfache so weit wie möglich.";
const CLARITY_JA = "明確さを保ちつつ、可能な限り簡潔にしてください。";
const CLARITY_KO = "명확하게 작성하되 가능한 한 단순하게 유지하세요.";
const CLARITY_AR = "اجعل كلامك واضحًا، ولكن بسّطه قدر الإمكان.";
const CLARITY_HI = "इसे स्पष्ट रखें, लेकिन जितना संभव हो उतना सरल रखें।";

export const LOCALE_DICTIONARIES: Readonly<Record<SupportedLocale, LocaleMessages>> = {
	en: {
		languageLabel: "English",
		clarityInstruction: CLARITY_EN,
		taskHeader: "# Task other agent is doing",
		outputHeader: "# Its output",
		clarificationHeader: "# User clarification",
		criticTask: `You are in the same working dir. Verify implementation correctness and write a follow-up, or call ${FINISH_TASK_TOOL_NAME} when the task is finished. ${CLARITY_EN}`,
		userQueryHeader: "# User query",
		formulateTask: `You are in the same working dir. Formulate the task for the other coding agent from this query (afterwards verify its output and write follow-ups or call ${FINISH_TASK_TOOL_NAME}), or call ${FINISH_TASK_TOOL_NAME} if nothing needs to be done. ${CLARITY_EN}`,
		formulateFollowup: `Formulate the task for the other coding agent from this query, or call ${FINISH_TASK_TOOL_NAME} if nothing needs to be done.`,
		critiqueHeader: "# Agent critique",
		emptyOutputPlaceholder: "(no assistant text output)",
		taskFinishedNote: "Task finished.",
		respondInLanguage: "Respond in English.",
		actorFacingLanguageTemplate: "Write tasks and follow-ups for the other agent in {language}.",
		mixedLanguageTemplate:
			"Use English as your working language, but write tasks and follow-ups for the other agent in {language}.",
	},
	ru: {
		languageLabel: "Русский (Russian)",
		clarityInstruction: CLARITY_RU,
		taskHeader: "# Задача другого агента",
		outputHeader: "# Его вывод",
		clarificationHeader: "# Уточнение пользователя",
		criticTask: `Ты в той же рабочей директории. Проверь корректность реализации и напиши следующее сообщение, или вызови ${FINISH_TASK_TOOL_NAME}, когда задача завершена. ${CLARITY_RU}`,
		userQueryHeader: "# Запрос пользователя",
		formulateTask: `Ты в той же рабочей директории. Сформулируй задачу для другого агента по этому запросу (затем проверяй его вывод и пиши следующие сообщения или вызови ${FINISH_TASK_TOOL_NAME}), или вызови ${FINISH_TASK_TOOL_NAME}, если ничего делать не нужно. ${CLARITY_RU}`,
		formulateFollowup: `Сформулируй задачу для другого агента по этому запросу, или вызови ${FINISH_TASK_TOOL_NAME}, если ничего делать не нужно.`,
		critiqueHeader: "# Критика агента",
		emptyOutputPlaceholder: "(нет текстового вывода ассистента)",
		taskFinishedNote: "Задача завершена.",
		respondInLanguage: "Отвечай на русском языке.",
		actorFacingLanguageTemplate:
			"Задачи и следующие сообщения для другого агента пиши на языке: {language}.",
		mixedLanguageTemplate:
			"Используй русский язык как рабочий, но задачи и следующие сообщения для другого агента пиши на языке: {language}.",
	},
	"zh-CN": {
		languageLabel: "简体中文 (Simplified Chinese)",
		clarityInstruction: CLARITY_ZH_CN,
		taskHeader: "# 另一个代理正在执行的任务",
		outputHeader: "# 其输出",
		clarificationHeader: "# 用户补充说明",
		criticTask: `你在同一个工作目录中。验证实现的正确性并编写后续提示，或在任务完成时调用 ${FINISH_TASK_TOOL_NAME}。${CLARITY_ZH_CN}`,
		userQueryHeader: "# 用户请求",
		formulateTask: `你在同一个工作目录中。根据此请求为另一个编码代理制定任务（之后验证其输出并编写后续提示或调用 ${FINISH_TASK_TOOL_NAME}），如果无需执行任何操作则调用 ${FINISH_TASK_TOOL_NAME}。${CLARITY_ZH_CN}`,
		formulateFollowup: `根据此请求为另一个编码代理制定任务，如果无需执行任何操作则调用 ${FINISH_TASK_TOOL_NAME}。`,
		critiqueHeader: "# 代理评审意见",
		emptyOutputPlaceholder: "(无助手文本输出)",
		taskFinishedNote: "任务已完成。",
		respondInLanguage: "请使用简体中文回复。",
		actorFacingLanguageTemplate: "发给另一个代理的任务和后续提示请使用{language}编写。",
		mixedLanguageTemplate:
			"请使用简体中文作为工作语言，但发给另一个代理的任务和后续提示请使用{language}编写。",
	},
	es: {
		languageLabel: "Español (Spanish)",
		clarityInstruction: CLARITY_ES,
		taskHeader: "# Tarea que realiza el otro agente",
		outputHeader: "# Su salida",
		clarificationHeader: "# Aclaración del usuario",
		criticTask: `Estás en el mismo directorio de trabajo. Verifica la corrección de la implementación y escribe un mensaje de seguimiento, o llama a ${FINISH_TASK_TOOL_NAME} cuando la tarea esté terminada. ${CLARITY_ES}`,
		userQueryHeader: "# Consulta del usuario",
		formulateTask: `Estás en el mismo directorio de trabajo. Formula la tarea para el otro agente de programación a partir de esta consulta (después verifica su salida y escribe seguimientos o llama a ${FINISH_TASK_TOOL_NAME}), o llama a ${FINISH_TASK_TOOL_NAME} si no hay nada que hacer. ${CLARITY_ES}`,
		formulateFollowup: `Formula la tarea para el otro agente de programación a partir de esta consulta, o llama a ${FINISH_TASK_TOOL_NAME} si no hay nada que hacer.`,
		critiqueHeader: "# Crítica del agente",
		emptyOutputPlaceholder: "(sin salida de texto del asistente)",
		taskFinishedNote: "Tarea terminada.",
		respondInLanguage: "Responde en español.",
		actorFacingLanguageTemplate:
			"Escribe las tareas y mensajes de seguimiento para el otro agente en {language}.",
		mixedLanguageTemplate:
			"Usa el español como idioma de trabajo, pero escribe las tareas y mensajes de seguimiento para el otro agente en {language}.",
	},
	pt: {
		languageLabel: "Português (Portuguese)",
		clarityInstruction: CLARITY_PT,
		taskHeader: "# Tarefa que o outro agente está executando",
		outputHeader: "# Sua saída",
		clarificationHeader: "# Esclarecimento do usuário",
		criticTask: `Você está no mesmo diretório de trabalho. Verifique a correção da implementação e escreva uma mensagem de acompanhamento, ou chame ${FINISH_TASK_TOOL_NAME} quando a tarefa estiver concluída. ${CLARITY_PT}`,
		userQueryHeader: "# Consulta do usuário",
		formulateTask: `Você está no mesmo diretório de trabalho. Formule a tarefa para o outro agente de programação a partir desta consulta (depois verifique sua saída e escreva acompanhamentos ou chame ${FINISH_TASK_TOOL_NAME}), ou chame ${FINISH_TASK_TOOL_NAME} se nada precisar ser feito. ${CLARITY_PT}`,
		formulateFollowup: `Formule a tarefa para o outro agente de programação a partir desta consulta, ou chame ${FINISH_TASK_TOOL_NAME} se nada precisar ser feito.`,
		critiqueHeader: "# Crítica do agente",
		emptyOutputPlaceholder: "(sem saída de texto do assistente)",
		taskFinishedNote: "Tarefa concluída.",
		respondInLanguage: "Responda em português.",
		actorFacingLanguageTemplate:
			"Escreva as tarefas e mensagens de acompanhamento para o outro agente em {language}.",
		mixedLanguageTemplate:
			"Use o português como idioma de trabalho, mas escreva as tarefas e mensagens de acompanhamento para o outro agente em {language}.",
	},
	fr: {
		languageLabel: "Français (French)",
		clarityInstruction: CLARITY_FR,
		taskHeader: "# Tâche effectuée par l'autre agent",
		outputHeader: "# Sa sortie",
		clarificationHeader: "# Précision de l'utilisateur",
		criticTask: `Tu es dans le même répertoire de travail. Vérifie l'exactitude de l'implémentation et rédige un message de suivi, ou appelle ${FINISH_TASK_TOOL_NAME} lorsque la tâche est terminée. ${CLARITY_FR}`,
		userQueryHeader: "# Requête de l'utilisateur",
		formulateTask: `Tu es dans le même répertoire de travail. Formule la tâche pour l'autre agent de codage à partir de cette requête (puis vérifie sa sortie et rédige des suivis ou appelle ${FINISH_TASK_TOOL_NAME}), ou appelle ${FINISH_TASK_TOOL_NAME} s'il n'y a rien à faire. ${CLARITY_FR}`,
		formulateFollowup: `Formule la tâche pour l'autre agent de codage à partir de cette requête, ou appelle ${FINISH_TASK_TOOL_NAME} s'il n'y a rien à faire.`,
		critiqueHeader: "# Critique de l'agent",
		emptyOutputPlaceholder: "(aucune sortie texte de l'assistant)",
		taskFinishedNote: "Tâche terminée.",
		respondInLanguage: "Réponds en français.",
		actorFacingLanguageTemplate:
			"Rédige les tâches et messages de suivi destinés à l'autre agent en {language}.",
		mixedLanguageTemplate:
			"Utilise le français comme langue de travail, mais rédige les tâches et messages de suivi destinés à l'autre agent en {language}.",
	},
	de: {
		languageLabel: "Deutsch (German)",
		clarityInstruction: CLARITY_DE,
		taskHeader: "# Aufgabe des anderen Agenten",
		outputHeader: "# Seine Ausgabe",
		clarificationHeader: "# Klarstellung des Benutzers",
		criticTask: `Du befindest dich im selben Arbeitsverzeichnis. Überprüfe die Korrektheit der Implementierung und schreibe eine Folgeanweisung, oder rufe ${FINISH_TASK_TOOL_NAME} auf, wenn die Aufgabe abgeschlossen ist. ${CLARITY_DE}`,
		userQueryHeader: "# Benutzeranfrage",
		formulateTask: `Du befindest dich im selben Arbeitsverzeichnis. Formuliere aus dieser Anfrage die Aufgabe für den anderen Coding-Agenten (überprüfe danach dessen Ausgabe und schreibe Folgeanweisungen oder rufe ${FINISH_TASK_TOOL_NAME} auf), oder rufe ${FINISH_TASK_TOOL_NAME} auf, falls nichts zu tun ist. ${CLARITY_DE}`,
		formulateFollowup: `Formuliere aus dieser Anfrage die Aufgabe für den anderen Coding-Agenten, oder rufe ${FINISH_TASK_TOOL_NAME} auf, falls nichts zu tun ist.`,
		critiqueHeader: "# Agenten-Kritik",
		emptyOutputPlaceholder: "(keine Textausgabe des Assistenten)",
		taskFinishedNote: "Aufgabe abgeschlossen.",
		respondInLanguage: "Antworte auf Deutsch.",
		actorFacingLanguageTemplate:
			"Verfasse Aufgaben und Folgeanweisungen für den anderen Agenten auf {language}.",
		mixedLanguageTemplate:
			"Verwende Deutsch als Arbeitssprache, aber verfasse Aufgaben und Folgeanweisungen für den anderen Agenten auf {language}.",
	},
	ja: {
		languageLabel: "日本語 (Japanese)",
		clarityInstruction: CLARITY_JA,
		taskHeader: "# 別のエージェントが実行中のタスク",
		outputHeader: "# その出力",
		clarificationHeader: "# ユーザーからの補足",
		criticTask: `同じ作業ディレクトリにいます。実装の正確性を確認してフォローアップを書くか、タスクが完了していれば ${FINISH_TASK_TOOL_NAME} を呼び出してください。${CLARITY_JA}`,
		userQueryHeader: "# ユーザーのクエリ",
		formulateTask: `同じ作業ディレクトリにいます。このクエリから別のコーディングエージェント向けのタスクを作成してください（その後、出力を確認してフォローアップを書くか ${FINISH_TASK_TOOL_NAME} を呼び出してください）。何もする必要がなければ ${FINISH_TASK_TOOL_NAME} を呼び出してください。${CLARITY_JA}`,
		formulateFollowup: `このクエリから別のコーディングエージェント向けのタスクを作成するか、何もする必要がなければ ${FINISH_TASK_TOOL_NAME} を呼び出してください。`,
		critiqueHeader: "# エージェントの批評",
		emptyOutputPlaceholder: "(アシスタントのテキスト出力なし)",
		taskFinishedNote: "タスクが完了しました。",
		respondInLanguage: "日本語で応答してください。",
		actorFacingLanguageTemplate:
			"もう一方のエージェント向けのタスクやフォローアップは {language} で記述してください。",
		mixedLanguageTemplate:
			"作業言語には日本語を使用し、もう一方のエージェント向けのタスクやフォローアップは {language} で記述してください。",
	},
	ko: {
		languageLabel: "한국어 (Korean)",
		clarityInstruction: CLARITY_KO,
		taskHeader: "# 다른 에이전트가 수행 중인 작업",
		outputHeader: "# 에이전트 출력",
		clarificationHeader: "# 사용자 추가 설명",
		criticTask: `같은 작업 디렉터리에 있습니다. 구현의 정확성을 검증하고 후속 메시지를 작성하거나, 작업이 완료되었으면 ${FINISH_TASK_TOOL_NAME}를 호출하세요. ${CLARITY_KO}`,
		userQueryHeader: "# 사용자 요청",
		formulateTask: `같은 작업 디렉터리에 있습니다. 이 요청을 바탕으로 다른 코딩 에이전트에게 줄 작업을 구체화하세요(이후 출력을 검증하고 후속 메시지를 작성하거나 ${FINISH_TASK_TOOL_NAME}를 호출하세요). 할 작업이 없다면 ${FINISH_TASK_TOOL_NAME}를 호출하세요. ${CLARITY_KO}`,
		formulateFollowup: `이 요청을 바탕으로 다른 코딩 에이전트에게 줄 작업을 구체화하거나, 할 작업이 없다면 ${FINISH_TASK_TOOL_NAME}를 호출하세요.`,
		critiqueHeader: "# 에이전트 비평",
		emptyOutputPlaceholder: "(어시스턴트 텍스트 출력 없음)",
		taskFinishedNote: "작업이 완료되었습니다.",
		respondInLanguage: "한국어로 응답하세요.",
		actorFacingLanguageTemplate:
			"다른 에이전트에게 전달할 작업과 후속 메시지는 {language} 언어로 작성하세요.",
		mixedLanguageTemplate:
			"작업 언어로는 한국어를 사용하되, 다른 에이전트에게 전달할 작업과 후속 메시지는 {language} 언어로 작성하세요.",
	},
	ar: {
		languageLabel: "العربية (Arabic)",
		clarityInstruction: CLARITY_AR,
		taskHeader: "# المهمة التي ينفذها الوكيل الآخر",
		outputHeader: "# مخرجاته",
		clarificationHeader: "# توضيح المستخدم",
		criticTask: `أنت في نفس مجلد العمل. تحقق من صحة التنفيذ واكتب رسالة متابعة، أو استدعِ ${FINISH_TASK_TOOL_NAME} عند اكتمال المهمة. ${CLARITY_AR}`,
		userQueryHeader: "# طلب المستخدم",
		formulateTask: `أنت في نفس مجلد العمل. صُغ المهمة لوكيل البرمجة الآخر بناءً على هذا الطلب (ثم تحقق من مخرجاته واكتب رسائل متابعة أو استدعِ ${FINISH_TASK_TOOL_NAME})، أو استدعِ ${FINISH_TASK_TOOL_NAME} إذا لم يكن هناك ما يلزم فعله. ${CLARITY_AR}`,
		formulateFollowup: `صُغ المهمة لوكيل البرمجة الآخر بناءً على هذا الطلب، أو استدعِ ${FINISH_TASK_TOOL_NAME} إذا لم يكن هناك ما يلزم فعله.`,
		critiqueHeader: "# نقد الوكيل",
		emptyOutputPlaceholder: "(لا توجد مخرجات نصية من المساعد)",
		taskFinishedNote: "اكتملت المهمة.",
		respondInLanguage: "أجب باللغة العربية.",
		actorFacingLanguageTemplate:
			"اكتب المهام ورسائل المتابعة الموجهة للوكيل الآخر باللغة: {language}.",
		mixedLanguageTemplate:
			"استخدم اللغة العربية كلغة عمل، ولكن اكتب المهام ورسائل المتابعة الموجهة للوكيل الآخر باللغة: {language}.",
	},
	hi: {
		languageLabel: "हिन्दी (Hindi)",
		clarityInstruction: CLARITY_HI,
		taskHeader: "# दूसरे एजेंट द्वारा किया जा रहा कार्य",
		outputHeader: "# उसका आउटपुट",
		clarificationHeader: "# उपयोगकर्ता स्पष्टीकरण",
		criticTask: `आप उसी कार्यशील निर्देशिका में हैं। कार्यान्वयन की शुद्धता सत्यापित करें और फ़ॉलो-अप लिखें, या कार्य पूरा होने पर ${FINISH_TASK_TOOL_NAME} कॉल करें। ${CLARITY_HI}`,
		userQueryHeader: "# उपयोगकर्ता प्रश्न",
		formulateTask: `आप उसी कार्यशील निर्देशिका में हैं। इस प्रश्न से दूसरे कोडिंग एजेंट के लिए कार्य तैयार करें (इसके बाद उसके आउटपुट को सत्यापित करें और फ़ॉलो-अप लिखें या ${FINISH_TASK_TOOL_NAME} कॉल करें), या यदि कुछ करने की आवश्यकता नहीं है तो ${FINISH_TASK_TOOL_NAME} कॉल करें। ${CLARITY_HI}`,
		formulateFollowup: `इस प्रश्न से दूसरे कोडिंग एजेंट के लिए कार्य तैयार करें, या यदि कुछ करने की आवश्यकता नहीं है तो ${FINISH_TASK_TOOL_NAME} कॉल करें।`,
		critiqueHeader: "# एजेंट समीक्षा",
		emptyOutputPlaceholder: "(सहायक का कोई टेक्स्ट आउटपुट नहीं)",
		taskFinishedNote: "कार्य पूरा हुआ।",
		respondInLanguage: "हिन्दी में उत्तर दें।",
		actorFacingLanguageTemplate: "दूसरे एजेंट के लिए कार्य और फ़ॉलो-अप संदेश {language} में लिखें।",
		mixedLanguageTemplate:
			"कार्य भाषा के रूप में हिन्दी का उपयोग करें, लेकिन दूसरे एजेंट के लिए कार्य और फ़ॉलो-अप संदेश {language} में लिखें।",
	},
};

const BCP47_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

const PRIMARY_SUBTAG_TO_LOCALE: Readonly<Record<string, SupportedLocale>> = {
	en: "en",
	ru: "ru",
	zh: "zh-CN",
	es: "es",
	pt: "pt",
	fr: "fr",
	de: "de",
	ja: "ja",
	ko: "ko",
	ar: "ar",
	hi: "hi",
};

/**
 * Resolve and validate a BCP-47/POSIX locale tag to a canonical SupportedLocale.
 * - Normalizes underscores to hyphens and case-insensitively matches canonical locales.
 * - Falls back regional/script variants (e.g. "en-US", "pt_BR", "zh-Hans", "zh") by primary subtag.
 * - Throws an explicit validation Error for non-strings, malformed tags, or unsupported languages.
 */
export function resolveLocale(raw: unknown, fieldName = "locale"): SupportedLocale {
	if (typeof raw !== "string") {
		throw new Error(`Invalid "${fieldName}": expected locale string`);
	}
	const normalized = raw.trim().replaceAll("_", "-");
	if (normalized.length === 0 || !BCP47_TAG_PATTERN.test(normalized)) {
		throw new Error(
			`Invalid "${fieldName}" ("${raw}"): expected valid BCP-47 locale tag (${SUPPORTED_LOCALES.join(", ")})`,
		);
	}

	const lower = normalized.toLowerCase();
	for (const candidate of SUPPORTED_LOCALES) {
		if (candidate.toLowerCase() === lower) {
			return candidate;
		}
	}

	const primary = lower.split("-")[0];
	const fallback = primary !== undefined ? PRIMARY_SUBTAG_TO_LOCALE[primary] : undefined;
	if (fallback !== undefined) {
		return fallback;
	}

	throw new Error(
		`Invalid "${fieldName}" ("${raw}"): unsupported language (supported: ${SUPPORTED_LOCALES.join(", ")})`,
	);
}

export function isSupportedLocale(value: unknown): value is SupportedLocale {
	return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

export function getLocaleMessages(locale: SupportedLocale | undefined): LocaleMessages {
	return LOCALE_DICTIONARIES[locale ?? "en"];
}

/**
 * Resolve effective prompt fragments by message recipient:
 * - Critic-addressed prompts use criticLanguage (defaulting to "en").
 * - Actor-addressed critiqueHeader uses actorLanguage (defaulting to "en").
 * - Explicit user prompt overrides take precedence over dictionary defaults.
 */
export function resolveLocalizedPrompts(
	actorLanguage?: SupportedLocale | undefined,
	criticLanguage?: SupportedLocale | undefined,
	overrides?: Partial<LocalePromptsSubset> | undefined,
): LocalePromptsSubset {
	const criticDict = getLocaleMessages(criticLanguage);
	const actorDict = getLocaleMessages(actorLanguage);

	return {
		taskHeader: overrides?.taskHeader ?? criticDict.taskHeader,
		outputHeader: overrides?.outputHeader ?? criticDict.outputHeader,
		clarificationHeader: overrides?.clarificationHeader ?? criticDict.clarificationHeader,
		criticTask: overrides?.criticTask ?? criticDict.criticTask,
		userQueryHeader: overrides?.userQueryHeader ?? criticDict.userQueryHeader,
		formulateTask: overrides?.formulateTask ?? criticDict.formulateTask,
		critiqueHeader: overrides?.critiqueHeader ?? actorDict.critiqueHeader,
	};
}

export function buildActorLanguageInstruction(
	actorLanguage: SupportedLocale | undefined,
): string | undefined {
	if (actorLanguage === undefined) {
		return undefined;
	}
	return getLocaleMessages(actorLanguage).respondInLanguage;
}

export function buildCriticLanguageInstruction(
	criticLanguage: SupportedLocale | undefined,
	actorLanguage: SupportedLocale | undefined,
): string | undefined {
	if (criticLanguage === undefined && actorLanguage === undefined) {
		return undefined;
	}

	const criticDict = getLocaleMessages(criticLanguage);

	if (actorLanguage === undefined) {
		return criticDict.respondInLanguage;
	}

	const actorLabel = getLocaleMessages(actorLanguage).languageLabel;
	const actorFacingClause = criticDict.actorFacingLanguageTemplate.replace(
		"{language}",
		actorLabel,
	);

	if (criticLanguage === undefined) {
		return actorFacingClause;
	}

	if (criticLanguage === actorLanguage) {
		return `${criticDict.respondInLanguage} ${actorFacingClause}`;
	}

	return criticDict.mixedLanguageTemplate.replace("{language}", actorLabel);
}

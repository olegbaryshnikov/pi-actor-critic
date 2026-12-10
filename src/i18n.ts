import {
	PROMPT_PLACEHOLDERS,
	type PromptTemplateKey,
	renderPromptTemplate,
	validatePromptTemplate,
} from "./templates.ts";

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

export type ResolvedPromptOverrides = Partial<Record<PromptTemplateKey, string>>;

export interface LocalePromptsSubset {
	readonly actorInitial: string;
	readonly criticInitialReview: string;
	readonly criticReview: string;
	readonly formulateInitial: string;
	readonly formulateFollowup: string;
	readonly clarification: string;
	readonly critique: string;
	readonly clarityInstruction: string;
	readonly completionInstruction: string;
	readonly actorLanguageInstruction: string | undefined;
	readonly criticLanguageInstruction: string | undefined;
	readonly criticRespondInLanguage: string;
	readonly criticActorFacingLanguage: string;
	readonly criticMixedLanguage: string;
	readonly taskHeader: string;
	readonly outputHeader: string;
	readonly clarificationHeader: string;
	readonly criticTask: string;
	readonly userQueryHeader: string;
	readonly formulateTask: string;
	readonly critiqueHeader: string;
	readonly emptyOutputPlaceholder: string;
	readonly taskFinishedNote: string;
}

export interface LocaleMessages {
	readonly languageLabel: string;
	readonly clarityInstruction: string;
	readonly completionInstruction: string;
	readonly taskHeader: string;
	readonly outputHeader: string;
	readonly clarificationHeader: string;
	readonly criticTask: string;
	readonly userQueryHeader: string;
	readonly formulateTask: string;
	readonly formulateFollowup: string;
	readonly critiqueHeader: string;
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

const COMPLETION_EN = `When the task is finished, call ${FINISH_TASK_TOOL_NAME} with a short completion message in summary.`;
const COMPLETION_RU = `Когда задача завершена, вызови ${FINISH_TASK_TOOL_NAME} с коротким сообщением о завершении в summary.`;
const COMPLETION_ZH_CN = `当任务完成时，调用 ${FINISH_TASK_TOOL_NAME} 并在 summary 中提供简短的完成消息。`;
const COMPLETION_ES = `Cuando la tarea esté terminada, llama a ${FINISH_TASK_TOOL_NAME} con un mensaje breve de finalización en summary.`;
const COMPLETION_PT = `Quando a tarefa estiver concluída, chame ${FINISH_TASK_TOOL_NAME} com uma mensagem curta de conclusão em summary.`;
const COMPLETION_FR = `Lorsque la tâche est terminée, appelle ${FINISH_TASK_TOOL_NAME} avec un court message de fin dans summary.`;
const COMPLETION_DE = `Wenn die Aufgabe abgeschlossen ist, rufe ${FINISH_TASK_TOOL_NAME} mit einer kurzen Abschlussnachricht in summary auf.`;
const COMPLETION_JA = `タスクが完了したら、summary に短い完了メッセージを添えて ${FINISH_TASK_TOOL_NAME} を呼び出してください。`;
const COMPLETION_KO = `작업이 완료되면 summary에 짧은 완료 메시지를 담아 ${FINISH_TASK_TOOL_NAME}를 호출하세요.`;
const COMPLETION_AR = `عند اكتمال المهمة، استدعِ ${FINISH_TASK_TOOL_NAME} مع رسالة إكمال قصيرة في summary.`;
const COMPLETION_HI = `जब कार्य पूरा हो जाए, तो summary में एक संक्षिप्त समापन संदेश के साथ ${FINISH_TASK_TOOL_NAME} कॉल करें।`;

const CRITIC_TASK_TEMPLATES: Readonly<Record<SupportedLocale, string>> = {
	en: `You are in the same working dir. Verify implementation correctness and write a follow-up, or call ${FINISH_TASK_TOOL_NAME} when the task is finished. {{clarityInstruction}} {{completionInstruction}}`,
	ru: `Ты в той же рабочей директории. Проверь корректность реализации и напиши следующее сообщение, или вызови ${FINISH_TASK_TOOL_NAME}, когда задача завершена. {{clarityInstruction}} {{completionInstruction}}`,
	"zh-CN": `你在同一个工作目录中。验证实现的正确性并编写后续提示，或在任务完成时调用 ${FINISH_TASK_TOOL_NAME}。{{clarityInstruction}}{{completionInstruction}}`,
	es: `Estás en el mismo directorio de trabajo. Verifica la corrección de la implementación y escribe un mensaje de seguimiento, o llama a ${FINISH_TASK_TOOL_NAME} cuando la tarea esté terminada. {{clarityInstruction}} {{completionInstruction}}`,
	pt: `Você está no mesmo diretório de trabalho. Verifique a correção da implementação e escreva uma mensagem de acompanhamento, ou chame ${FINISH_TASK_TOOL_NAME} quando a tarefa estiver concluída. {{clarityInstruction}} {{completionInstruction}}`,
	fr: `Tu es dans le même répertoire de travail. Vérifie l'exactitude de l'implémentation et rédige un message de suivi, ou appelle ${FINISH_TASK_TOOL_NAME} lorsque la tâche est terminée. {{clarityInstruction}} {{completionInstruction}}`,
	de: `Du befindest dich im selben Arbeitsverzeichnis. Überprüfe die Korrektheit der Implementierung und schreibe eine Folgeanweisung, oder rufe ${FINISH_TASK_TOOL_NAME} auf, wenn die Aufgabe abgeschlossen ist. {{clarityInstruction}} {{completionInstruction}}`,
	ja: `同じ作業ディレクトリにいます。実装の正確性を確認してフォローアップを書くか、タスクが完了していれば ${FINISH_TASK_TOOL_NAME} を呼び出してください。{{clarityInstruction}}{{completionInstruction}}`,
	ko: `같은 작업 디렉터리에 있습니다. 구현의 정확성을 검증하고 후속 메시지를 작성하거나, 작업이 완료되었으면 ${FINISH_TASK_TOOL_NAME}를 호출하세요. {{clarityInstruction}} {{completionInstruction}}`,
	ar: `أنت في نفس مجلد العمل. تحقق من صحة التنفيذ واكتب رسالة متابعة، أو استدعِ ${FINISH_TASK_TOOL_NAME} عند اكتمال المهمة. {{clarityInstruction}} {{completionInstruction}}`,
	hi: `आप उसी कार्यशील निर्देशिका में हैं। कार्यान्वयन की शुद्धता सत्यापित करें और फ़ॉलो-अप लिखें, या कार्य पूरा होने पर ${FINISH_TASK_TOOL_NAME} कॉल करें। {{clarityInstruction}} {{completionInstruction}}`,
};

const FORMULATE_TASK_TEMPLATES: Readonly<Record<SupportedLocale, string>> = {
	en: `You are in the same working dir. Formulate the task for the other coding agent from this query (afterwards verify its output and write follow-ups or call ${FINISH_TASK_TOOL_NAME}), or call ${FINISH_TASK_TOOL_NAME} if nothing needs to be done. {{clarityInstruction}} {{completionInstruction}}`,
	ru: `Ты в той же рабочей директории. Сформулируй задачу для другого агента по этому запросу (затем проверяй его вывод и пиши следующие сообщения или вызови ${FINISH_TASK_TOOL_NAME}), или вызови ${FINISH_TASK_TOOL_NAME}, если ничего делать не нужно. {{clarityInstruction}} {{completionInstruction}}`,
	"zh-CN": `你在同一个工作目录中。根据此请求为另一个编码代理制定任务（之后验证其输出并编写后续提示或调用 ${FINISH_TASK_TOOL_NAME}），如果无需执行任何操作则调用 ${FINISH_TASK_TOOL_NAME}。{{clarityInstruction}}{{completionInstruction}}`,
	es: `Estás en el mismo directorio de trabajo. Formula la tarea para el otro agente de programación a partir de esta consulta (después verifica su salida y escribe seguimientos o llama a ${FINISH_TASK_TOOL_NAME}), o llama a ${FINISH_TASK_TOOL_NAME} si no hay nada que hacer. {{clarityInstruction}} {{completionInstruction}}`,
	pt: `Você está no mesmo diretório de trabalho. Formule a tarefa para o outro agente de programação a partir desta consulta (depois verifique sua saída e escreva acompanhamentos ou chame ${FINISH_TASK_TOOL_NAME}), ou chame ${FINISH_TASK_TOOL_NAME} se nada precisar ser feito. {{clarityInstruction}} {{completionInstruction}}`,
	fr: `Tu es dans le même répertoire de travail. Formule la tâche pour l'autre agent de codage à partir de cette requête (puis vérifie sa sortie et rédige des suivis ou appelle ${FINISH_TASK_TOOL_NAME}), ou appelle ${FINISH_TASK_TOOL_NAME} s'il n'y a rien à faire. {{clarityInstruction}} {{completionInstruction}}`,
	de: `Du befindest dich im selben Arbeitsverzeichnis. Formuliere aus dieser Anfrage die Aufgabe für den anderen Coding-Agenten (überprüfe danach dessen Ausgabe und schreibe Folgeanweisungen oder rufe ${FINISH_TASK_TOOL_NAME} auf), oder rufe ${FINISH_TASK_TOOL_NAME} auf, falls nichts zu tun ist. {{clarityInstruction}} {{completionInstruction}}`,
	ja: `同じ作業ディレクトリにいます。このクエリから別のコーディングエージェント向けのタスクを作成してください（その後、出力を確認してフォローアップを書くか ${FINISH_TASK_TOOL_NAME} を呼び出してください）。何もする必要がなければ ${FINISH_TASK_TOOL_NAME} を呼び出してください。{{clarityInstruction}}{{completionInstruction}}`,
	ko: `같은 작업 디렉터리에 있습니다. 이 요청을 바탕으로 다른 코딩 에이전트에게 줄 작업을 구체화하세요(이후 출력을 검증하고 후속 메시지를 작성하거나 ${FINISH_TASK_TOOL_NAME}를 호출하세요). 할 작업이 없다면 ${FINISH_TASK_TOOL_NAME}를 호출하세요. {{clarityInstruction}} {{completionInstruction}}`,
	ar: `أنت في نفس مجلد العمل. صُغ المهمة لوكيل البرمجة الآخر بناءً على هذا الطلب (ثم تحقق من مخرجاته واكتب رسائل متابعة أو استدعِ ${FINISH_TASK_TOOL_NAME})، أو استدعِ ${FINISH_TASK_TOOL_NAME} إذا لم يكن هناك ما يلزم فعله. {{clarityInstruction}} {{completionInstruction}}`,
	hi: `आप उसी कार्यशील निर्देशिका में हैं। इस प्रश्न से दूसरे कोडिंग एजेंट के लिए कार्य तैयार करें (इसके बाद उसके आउटपुट को सत्यापित करें और फ़ॉलो-अप लिखें या ${FINISH_TASK_TOOL_NAME} कॉल करें), या यदि कुछ करने की आवश्यकता नहीं है तो ${FINISH_TASK_TOOL_NAME} कॉल करें। {{clarityInstruction}} {{completionInstruction}}`,
};

const OPTIONAL_INSTRUCTION_SET: ReadonlySet<string> = new Set([
	"clarityInstruction",
	"completionInstruction",
]);

function renderInitialClause(
	template: string,
	clarityInstruction: string,
	completionInstruction: string,
): string {
	return renderPromptTemplate(
		template,
		PROMPT_PLACEHOLDERS.criticTask,
		{ clarityInstruction, completionInstruction },
		"template",
		OPTIONAL_INSTRUCTION_SET,
	);
}

export const LOCALE_DICTIONARIES: Readonly<Record<SupportedLocale, LocaleMessages>> = {
	en: {
		languageLabel: "English",
		clarityInstruction: CLARITY_EN,
		completionInstruction: COMPLETION_EN,
		taskHeader: "# Task other agent is doing",
		outputHeader: "# Its output",
		clarificationHeader: "# User clarification",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.en, CLARITY_EN, COMPLETION_EN),
		userQueryHeader: "# User query",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.en, CLARITY_EN, COMPLETION_EN),
		formulateFollowup: `Formulate the task for the other coding agent from this query, or call ${FINISH_TASK_TOOL_NAME} if nothing needs to be done.`,
		critiqueHeader: "# Agent critique",
		emptyOutputPlaceholder: "(no assistant text output)",
		taskFinishedNote: "Task finished.",
		respondInLanguage: "Respond in English.",
		actorFacingLanguageTemplate: "Write tasks and follow-ups for the other agent in {{language}}.",
		mixedLanguageTemplate:
			"Use English as your working language, but write tasks and follow-ups for the other agent in {{language}}.",
	},
	ru: {
		languageLabel: "Русский (Russian)",
		clarityInstruction: CLARITY_RU,
		completionInstruction: COMPLETION_RU,
		taskHeader: "# Задача другого агента",
		outputHeader: "# Его вывод",
		clarificationHeader: "# Уточнение пользователя",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.ru, CLARITY_RU, COMPLETION_RU),
		userQueryHeader: "# Запрос пользователя",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.ru, CLARITY_RU, COMPLETION_RU),
		formulateFollowup: `Сформулируй задачу для другого агента по этому запросу, или вызови ${FINISH_TASK_TOOL_NAME}, если ничего делать не нужно.`,
		critiqueHeader: "# Критика агента",
		emptyOutputPlaceholder: "(нет текстового вывода ассистента)",
		taskFinishedNote: "Задача завершена.",
		respondInLanguage: "Отвечай на русском языке.",
		actorFacingLanguageTemplate:
			"Задачи и следующие сообщения для другого агента пиши на языке: {{language}}.",
		mixedLanguageTemplate:
			"Используй русский язык как рабочий, но задачи и следующие сообщения для другого агента пиши на языке: {{language}}.",
	},
	"zh-CN": {
		languageLabel: "简体中文 (Simplified Chinese)",
		clarityInstruction: CLARITY_ZH_CN,
		completionInstruction: COMPLETION_ZH_CN,
		taskHeader: "# 另一个代理正在执行的任务",
		outputHeader: "# 其输出",
		clarificationHeader: "# 用户补充说明",
		criticTask: renderInitialClause(
			CRITIC_TASK_TEMPLATES["zh-CN"],
			CLARITY_ZH_CN,
			COMPLETION_ZH_CN,
		),
		userQueryHeader: "# 用户请求",
		formulateTask: renderInitialClause(
			FORMULATE_TASK_TEMPLATES["zh-CN"],
			CLARITY_ZH_CN,
			COMPLETION_ZH_CN,
		),
		formulateFollowup: `根据此请求为另一个编码代理制定任务，如果无需执行任何操作则调用 ${FINISH_TASK_TOOL_NAME}。`,
		critiqueHeader: "# 代理评审意见",
		emptyOutputPlaceholder: "(无助手文本输出)",
		taskFinishedNote: "任务已完成。",
		respondInLanguage: "请使用简体中文回复。",
		actorFacingLanguageTemplate: "发给另一个代理的任务和后续提示请使用{{language}}编写。",
		mixedLanguageTemplate:
			"请使用简体中文作为工作语言，但发给另一个代理的任务和后续提示请使用{{language}}编写。",
	},
	es: {
		languageLabel: "Español (Spanish)",
		clarityInstruction: CLARITY_ES,
		completionInstruction: COMPLETION_ES,
		taskHeader: "# Tarea que realiza el otro agente",
		outputHeader: "# Su salida",
		clarificationHeader: "# Aclaración del usuario",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.es, CLARITY_ES, COMPLETION_ES),
		userQueryHeader: "# Consulta del usuario",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.es, CLARITY_ES, COMPLETION_ES),
		formulateFollowup: `Formula la tarea para el otro agente de programación a partir de esta consulta, o llama a ${FINISH_TASK_TOOL_NAME} si no hay nada que hacer.`,
		critiqueHeader: "# Crítica del agente",
		emptyOutputPlaceholder: "(sin salida de texto del asistente)",
		taskFinishedNote: "Tarea terminada.",
		respondInLanguage: "Responde en español.",
		actorFacingLanguageTemplate:
			"Escribe las tareas y mensajes de seguimiento para el otro agente en {{language}}.",
		mixedLanguageTemplate:
			"Usa el español como idioma de trabajo, pero escribe las tareas y mensajes de seguimiento para el otro agente en {{language}}.",
	},
	pt: {
		languageLabel: "Português (Portuguese)",
		clarityInstruction: CLARITY_PT,
		completionInstruction: COMPLETION_PT,
		taskHeader: "# Tarefa que o outro agente está executando",
		outputHeader: "# Sua saída",
		clarificationHeader: "# Esclarecimento do usuário",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.pt, CLARITY_PT, COMPLETION_PT),
		userQueryHeader: "# Consulta do usuário",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.pt, CLARITY_PT, COMPLETION_PT),
		formulateFollowup: `Formule a tarefa para o outro agente de programação a partir desta consulta, ou chame ${FINISH_TASK_TOOL_NAME} se nada precisar ser feito.`,
		critiqueHeader: "# Crítica do agente",
		emptyOutputPlaceholder: "(sem saída de texto do assistente)",
		taskFinishedNote: "Tarefa concluída.",
		respondInLanguage: "Responda em português.",
		actorFacingLanguageTemplate:
			"Escreva as tarefas e mensagens de acompanhamento para o outro agente em {{language}}.",
		mixedLanguageTemplate:
			"Use o português como idioma de trabalho, mas escreva as tarefas e mensagens de acompanhamento para o outro agente em {{language}}.",
	},
	fr: {
		languageLabel: "Français (French)",
		clarityInstruction: CLARITY_FR,
		completionInstruction: COMPLETION_FR,
		taskHeader: "# Tâche effectuée par l'autre agent",
		outputHeader: "# Sa sortie",
		clarificationHeader: "# Précision de l'utilisateur",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.fr, CLARITY_FR, COMPLETION_FR),
		userQueryHeader: "# Requête de l'utilisateur",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.fr, CLARITY_FR, COMPLETION_FR),
		formulateFollowup: `Formule la tâche pour l'autre agent de codage à partir de cette requête, ou appelle ${FINISH_TASK_TOOL_NAME} s'il n'y a rien à faire.`,
		critiqueHeader: "# Critique de l'agent",
		emptyOutputPlaceholder: "(aucune sortie texte de l'assistant)",
		taskFinishedNote: "Tâche terminée.",
		respondInLanguage: "Réponds en français.",
		actorFacingLanguageTemplate:
			"Rédige les tâches et messages de suivi destinés à l'autre agent en {{language}}.",
		mixedLanguageTemplate:
			"Utilise le français comme langue de travail, mais rédige les tâches et messages de suivi destinés à l'autre agent en {{language}}.",
	},
	de: {
		languageLabel: "Deutsch (German)",
		clarityInstruction: CLARITY_DE,
		completionInstruction: COMPLETION_DE,
		taskHeader: "# Aufgabe des anderen Agenten",
		outputHeader: "# Seine Ausgabe",
		clarificationHeader: "# Klarstellung des Benutzers",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.de, CLARITY_DE, COMPLETION_DE),
		userQueryHeader: "# Benutzeranfrage",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.de, CLARITY_DE, COMPLETION_DE),
		formulateFollowup: `Formuliere aus dieser Anfrage die Aufgabe für den anderen Coding-Agenten, oder rufe ${FINISH_TASK_TOOL_NAME} auf, falls nichts zu tun ist.`,
		critiqueHeader: "# Agenten-Kritik",
		emptyOutputPlaceholder: "(keine Textausgabe des Assistenten)",
		taskFinishedNote: "Aufgabe abgeschlossen.",
		respondInLanguage: "Antworte auf Deutsch.",
		actorFacingLanguageTemplate:
			"Verfasse Aufgaben und Folgeanweisungen für den anderen Agenten auf {{language}}.",
		mixedLanguageTemplate:
			"Verwende Deutsch als Arbeitssprache, aber verfasse Aufgaben und Folgeanweisungen für den anderen Agenten auf {{language}}.",
	},
	ja: {
		languageLabel: "日本語 (Japanese)",
		clarityInstruction: CLARITY_JA,
		completionInstruction: COMPLETION_JA,
		taskHeader: "# 別のエージェントが実行中のタスク",
		outputHeader: "# その出力",
		clarificationHeader: "# ユーザーからの補足",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.ja, CLARITY_JA, COMPLETION_JA),
		userQueryHeader: "# ユーザーのクエリ",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.ja, CLARITY_JA, COMPLETION_JA),
		formulateFollowup: `このクエリから別のコーディングエージェント向けのタスクを作成するか、何もする必要がなければ ${FINISH_TASK_TOOL_NAME} を呼び出してください。`,
		critiqueHeader: "# エージェントの批評",
		emptyOutputPlaceholder: "(アシスタントのテキスト出力なし)",
		taskFinishedNote: "タスクが完了しました。",
		respondInLanguage: "日本語で応答してください。",
		actorFacingLanguageTemplate:
			"もう一方のエージェント向けのタスクやフォローアップは {{language}} で記述してください。",
		mixedLanguageTemplate:
			"作業言語には日本語を使用し、もう一方のエージェント向けのタスクやフォローアップは {{language}} で記述してください。",
	},
	ko: {
		languageLabel: "한국어 (Korean)",
		clarityInstruction: CLARITY_KO,
		completionInstruction: COMPLETION_KO,
		taskHeader: "# 다른 에이전트가 수행 중인 작업",
		outputHeader: "# 에이전트 출력",
		clarificationHeader: "# 사용자 추가 설명",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.ko, CLARITY_KO, COMPLETION_KO),
		userQueryHeader: "# 사용자 요청",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.ko, CLARITY_KO, COMPLETION_KO),
		formulateFollowup: `이 요청을 바탕으로 다른 코딩 에이전트에게 줄 작업을 구체화하거나, 할 작업이 없다면 ${FINISH_TASK_TOOL_NAME}를 호출하세요.`,
		critiqueHeader: "# 에이전트 비평",
		emptyOutputPlaceholder: "(어시스턴트 텍스트 출력 없음)",
		taskFinishedNote: "작업이 완료되었습니다.",
		respondInLanguage: "한국어로 응답하세요.",
		actorFacingLanguageTemplate:
			"다른 에이전트에게 전달할 작업과 후속 메시지는 {{language}} 언어로 작성하세요.",
		mixedLanguageTemplate:
			"작업 언어로는 한국어를 사용하되, 다른 에이전트에게 전달할 작업과 후속 메시지는 {{language}} 언어로 작성하세요.",
	},
	ar: {
		languageLabel: "العربية (Arabic)",
		clarityInstruction: CLARITY_AR,
		completionInstruction: COMPLETION_AR,
		taskHeader: "# المهمة التي ينفذها الوكيل الآخر",
		outputHeader: "# مخرجاته",
		clarificationHeader: "# توضيح المستخدم",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.ar, CLARITY_AR, COMPLETION_AR),
		userQueryHeader: "# طلب المستخدم",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.ar, CLARITY_AR, COMPLETION_AR),
		formulateFollowup: `صُغ المهمة لوكيل البرمجة الآخر بناءً على هذا الطلب، أو استدعِ ${FINISH_TASK_TOOL_NAME} إذا لم يكن هناك ما يلزم فعله.`,
		critiqueHeader: "# نقد الوكيل",
		emptyOutputPlaceholder: "(لا توجد مخرجات نصية من المساعد)",
		taskFinishedNote: "اكتملت المهمة.",
		respondInLanguage: "أجب باللغة العربية.",
		actorFacingLanguageTemplate:
			"اكتب المهام ورسائل المتابعة الموجهة للوكيل الآخر باللغة: {{language}}.",
		mixedLanguageTemplate:
			"استخدم اللغة العربية كلغة عمل، ولكن اكتب المهام ورسائل المتابعة الموجهة للوكيل الآخر باللغة: {{language}}.",
	},
	hi: {
		languageLabel: "हिन्दी (Hindi)",
		clarityInstruction: CLARITY_HI,
		completionInstruction: COMPLETION_HI,
		taskHeader: "# दूसरे एजेंट द्वारा किया जा रहा कार्य",
		outputHeader: "# उसका आउटपुट",
		clarificationHeader: "# उपयोगकर्ता स्पष्टीकरण",
		criticTask: renderInitialClause(CRITIC_TASK_TEMPLATES.hi, CLARITY_HI, COMPLETION_HI),
		userQueryHeader: "# उपयोगकर्ता प्रश्न",
		formulateTask: renderInitialClause(FORMULATE_TASK_TEMPLATES.hi, CLARITY_HI, COMPLETION_HI),
		formulateFollowup: `इस प्रश्न से दूसरे कोडिंग एजेंट के लिए कार्य तैयार करें, या यदि कुछ करने की आवश्यकता नहीं है तो ${FINISH_TASK_TOOL_NAME} कॉल करें।`,
		critiqueHeader: "# एजेंट समीक्षा",
		emptyOutputPlaceholder: "(सहायक का कोई टेक्स्ट आउटपुट नहीं)",
		taskFinishedNote: "कार्य पूरा हुआ।",
		respondInLanguage: "हिन्दी में उत्तर दें।",
		actorFacingLanguageTemplate: "दूसरे एजेंट के लिए कार्य और फ़ॉलो-अप संदेश {{language}} में लिखें।",
		mixedLanguageTemplate:
			"कार्य भाषा के रूप में हिन्दी का उपयोग करें, लेकिन दूसरे एजेंट के लिए कार्य और फ़ॉलो-अप संदेश {{language}} में लिखें।",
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

export interface CriticLanguageTemplateSet {
	readonly respondInLanguage?: string | undefined;
	readonly actorFacingLanguageTemplate?: string | undefined;
	readonly mixedLanguageTemplate?: string | undefined;
}

export function buildActorLanguageInstruction(
	actorLanguage: SupportedLocale | undefined,
	customTemplate?: string | undefined,
): string | undefined {
	if (customTemplate !== undefined) {
		const label = actorLanguage !== undefined ? getLocaleMessages(actorLanguage).languageLabel : "";
		return renderPromptTemplate(
			customTemplate,
			PROMPT_PLACEHOLDERS.actorLanguageInstruction,
			{ language: label },
			"prompts.actorLanguageInstruction",
		);
	}
	if (actorLanguage === undefined) {
		return undefined;
	}
	return getLocaleMessages(actorLanguage).respondInLanguage;
}

export function buildCriticLanguageInstruction(
	criticLanguage: SupportedLocale | undefined,
	actorLanguage: SupportedLocale | undefined,
	templates?: CriticLanguageTemplateSet | undefined,
): string | undefined {
	if (criticLanguage === undefined && actorLanguage === undefined) {
		return undefined;
	}

	const criticDict = getLocaleMessages(criticLanguage);
	const criticLabel = criticDict.languageLabel;

	const respondTemplate = templates?.respondInLanguage ?? criticDict.respondInLanguage;
	const actorFacingTemplate =
		templates?.actorFacingLanguageTemplate ?? criticDict.actorFacingLanguageTemplate;
	const mixedTemplate = templates?.mixedLanguageTemplate ?? criticDict.mixedLanguageTemplate;

	if (actorLanguage === undefined) {
		return renderPromptTemplate(
			respondTemplate,
			PROMPT_PLACEHOLDERS.criticRespondInLanguage,
			{ criticLanguage: criticLabel },
			"prompts.criticRespondInLanguage",
		);
	}

	const actorLabel = getLocaleMessages(actorLanguage).languageLabel;
	const actorFacingClause = renderPromptTemplate(
		actorFacingTemplate,
		PROMPT_PLACEHOLDERS.criticActorFacingLanguage,
		{ language: actorLabel, criticLanguage: criticLabel },
		"prompts.criticActorFacingLanguage",
	);

	if (criticLanguage === undefined) {
		return actorFacingClause;
	}

	if (criticLanguage === actorLanguage) {
		const respondClause = renderPromptTemplate(
			respondTemplate,
			PROMPT_PLACEHOLDERS.criticRespondInLanguage,
			{ criticLanguage: criticLabel },
			"prompts.criticRespondInLanguage",
		);
		return `${respondClause} ${actorFacingClause}`;
	}

	return renderPromptTemplate(
		mixedTemplate,
		PROMPT_PLACEHOLDERS.criticMixedLanguage,
		{ language: actorLabel, criticLanguage: criticLabel },
		"prompts.criticMixedLanguage",
	);
}

const explicitOverridesRegistry = new WeakMap<LocalePromptsSubset, ResolvedPromptOverrides>();

export function getExplicitPromptOverrides(prompts: LocalePromptsSubset): ResolvedPromptOverrides {
	return explicitOverridesRegistry.get(prompts) ?? {};
}

function validateOverridesRecord(
	overrides: ResolvedPromptOverrides | undefined,
): ResolvedPromptOverrides {
	if (overrides === undefined) {
		return {};
	}
	const validated: Partial<Record<PromptTemplateKey, string>> = {};
	for (const key of Object.keys(PROMPT_PLACEHOLDERS) as PromptTemplateKey[]) {
		const val = overrides[key];
		if (val !== undefined) {
			validated[key] = validatePromptTemplate(key, val);
		}
	}
	return validated;
}

/**
 * Resolve complete prompt templates, instructions, and headers by message recipient:
 * - Critic-addressed templates and instructions use `criticLanguage` (defaulting to `"en"`).
 * - Actor-addressed templates (`actorInitial`, `critique`, `actorLanguageInstruction`) use `actorLanguage` (defaulting to `"en"`).
 * - Explicit overrides take precedence over localized defaults.
 */
export function resolveLocalizedPrompts(
	actorLanguage?: SupportedLocale | undefined,
	criticLanguage?: SupportedLocale | undefined,
	overrides?: ResolvedPromptOverrides | undefined,
): LocalePromptsSubset {
	const validated = validateOverridesRecord(overrides);
	const criticLocale = criticLanguage ?? "en";
	const criticDict = getLocaleMessages(criticLanguage);
	const actorDict = getLocaleMessages(actorLanguage);

	const clarityInstruction = validated.clarityInstruction ?? criticDict.clarityInstruction;
	const completionInstruction = validated.completionInstruction ?? criticDict.completionInstruction;
	const taskHeader = validated.taskHeader ?? criticDict.taskHeader;
	const outputHeader = validated.outputHeader ?? criticDict.outputHeader;
	const clarificationHeader = validated.clarificationHeader ?? criticDict.clarificationHeader;
	const userQueryHeader = validated.userQueryHeader ?? criticDict.userQueryHeader;
	const critiqueHeader = validated.critiqueHeader ?? actorDict.critiqueHeader;
	const emptyOutputPlaceholder =
		validated.emptyOutputPlaceholder ?? criticDict.emptyOutputPlaceholder;
	const taskFinishedNote =
		validated.taskFinishedNote ??
		getLocaleMessages(actorLanguage ?? criticLanguage).taskFinishedNote;

	const criticTaskTemplate = validated.criticTask ?? CRITIC_TASK_TEMPLATES[criticLocale];
	const criticTask = renderInitialClause(
		criticTaskTemplate,
		clarityInstruction,
		completionInstruction,
	);

	const formulateTaskTemplate = validated.formulateTask ?? FORMULATE_TASK_TEMPLATES[criticLocale];
	const formulateTask = renderInitialClause(
		formulateTaskTemplate,
		clarityInstruction,
		completionInstruction,
	);

	const criticRespondInLanguage = validated.criticRespondInLanguage ?? criticDict.respondInLanguage;
	const criticActorFacingLanguage =
		validated.criticActorFacingLanguage ?? criticDict.actorFacingLanguageTemplate;
	const criticMixedLanguage = validated.criticMixedLanguage ?? criticDict.mixedLanguageTemplate;

	const actorLanguageInstruction = buildActorLanguageInstruction(
		actorLanguage,
		validated.actorLanguageInstruction,
	);

	const criticLanguageInstruction =
		validated.criticLanguageInstruction !== undefined
			? renderPromptTemplate(
					validated.criticLanguageInstruction,
					PROMPT_PLACEHOLDERS.criticLanguageInstruction,
					{
						language: actorLanguage !== undefined ? actorDict.languageLabel : "",
						criticLanguage: criticDict.languageLabel,
					},
					"prompts.criticLanguageInstruction",
				)
			: buildCriticLanguageInstruction(criticLanguage, actorLanguage, {
					respondInLanguage: criticRespondInLanguage,
					actorFacingLanguageTemplate: criticActorFacingLanguage,
					mixedLanguageTemplate: criticMixedLanguage,
				});

	const actorInitial = validated.actorInitial ?? "{{task}}\n\n{{languageInstruction}}";
	const clarification = validated.clarification ?? `${clarificationHeader}\n{{clarifications}}`;
	const critique = validated.critique ?? `${critiqueHeader}\n{{followup}}`;
	const criticInitialReview =
		validated.criticInitialReview ??
		`${taskHeader}\n{{task}}\n\n{{clarifications}}\n\n${outputHeader}\n{{output}}\n\n${criticTaskTemplate}\n{{languageInstruction}}`;
	const criticReview =
		validated.criticReview ?? `{{clarifications}}\n\n${outputHeader}\n{{output}}`;
	const formulateInitial =
		validated.formulateInitial ??
		`${userQueryHeader}\n{{task}}\n\n${formulateTaskTemplate}\n{{languageInstruction}}`;
	const formulateFollowup =
		validated.formulateFollowup ??
		`${userQueryHeader}\n{{task}}\n\n${criticDict.formulateFollowup}`;

	const resolved: LocalePromptsSubset = {
		actorInitial,
		criticInitialReview,
		criticReview,
		formulateInitial,
		formulateFollowup,
		clarification,
		critique,
		clarityInstruction,
		completionInstruction,
		actorLanguageInstruction,
		criticLanguageInstruction,
		criticRespondInLanguage,
		criticActorFacingLanguage,
		criticMixedLanguage,
		taskHeader,
		outputHeader,
		clarificationHeader,
		criticTask,
		userQueryHeader,
		formulateTask,
		critiqueHeader,
		emptyOutputPlaceholder,
		taskFinishedNote,
	};

	explicitOverridesRegistry.set(resolved, validated);
	return resolved;
}

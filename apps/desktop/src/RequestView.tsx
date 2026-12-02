// Structured view of a change request or requirement (REQ-036-znu): a short
// description, a 3-column grid of its features, and clarifying questions the user
// answers in a grid of their own. Requests without these fields keep the plain editor.
import { useState, type ReactNode } from "react";
import { clarifyingOf, featuresOf, type ClarifyingQuestion, type Doc } from "./vault";

export function RequestView(props: {
  doc: Doc;
  /** Answers can be written (an undecided change request). Otherwise the questions are read-only. */
  canAnswer: boolean;
  identity: string;
  /** Edited answers; kept unsaved until Save (REQ-022-kgr). */
  onAnswers: (questions: ClarifyingQuestion[]) => void;
  /** The full markdown text, shown collapsed under "Full text". */
  fullText: ReactNode;
}) {
  const { doc } = props;
  const [mode, setMode] = useState<"overview" | "questions">("overview");
  const [open, setOpen] = useState<number | null>(null);
  const [showFull, setShowFull] = useState(false);
  const features = featuresOf(doc);
  const questions = clarifyingOf(doc);
  const answered = questions.filter((q) => q.answer?.trim()).length;
  const summary = typeof doc.data.summary === "string" ? doc.data.summary.trim() : "";

  const setAnswer = (i: number, answer: string) =>
    props.onAnswers(
      questions.map((q, j) =>
        j !== i
          ? q
          : answer.trim()
            ? { ...q, answer, answered_by: props.identity, answered_at: new Date().toISOString() }
            : { question: q.question },
      ),
    );

  if (mode === "questions") {
    return (
      <div className="request-view">
        <div className="row request-bar">
          <button
            type="button"
            onClick={() => {
              setMode("overview");
              setOpen(null);
            }}
          >
            ← Back
          </button>
          <span className="small muted">
            {questions.length} {questions.length === 1 ? "question" : "questions"}, {answered} answered
            {props.canAnswer ? "" : " · read-only"}
          </span>
        </div>
        <div className="card-grid">
          {questions.map((q, i) => (
            <div
              key={i}
              className={`card question-card ${open === i ? "open" : ""} ${q.answer?.trim() ? "answered" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => setOpen(i)}
              onKeyDown={(e) => e.key === "Enter" && setOpen(i)}
            >
              <div className="card-title">{q.question}</div>
              {open === i && props.canAnswer ? (
                <textarea
                  autoFocus
                  rows={4}
                  value={q.answer ?? ""}
                  placeholder="Your answer"
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setAnswer(i, e.target.value)}
                />
              ) : q.answer?.trim() ? (
                <div className="card-detail">{q.answer}</div>
              ) : (
                <div className="card-detail muted">Unanswered</div>
              )}
              {q.answered_by && open !== i && <div className="small muted">{q.answered_by}</div>}
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="request-view">
      {summary && <p className="request-summary">{summary}</p>}
      {questions.length > 0 && (
        <button type="button" className={`questions-button ${answered < questions.length ? "attention" : ""}`} onClick={() => setMode("questions")}>
          Clarifying questions{" "}
          <span className="small">
            {questions.length} {questions.length === 1 ? "question" : "questions"}, {answered} answered
          </span>
        </button>
      )}
      {features.length > 0 && (
        <div className="card-grid">
          {features.map((f, i) => (
            <div key={i} className="card">
              <div className="card-title">{f.title}</div>
              {f.detail && <div className="card-detail">{f.detail}</div>}
            </div>
          ))}
        </div>
      )}
      <button type="button" className="group-title full-text-toggle" onClick={() => setShowFull((v) => !v)}>
        {showFull ? "▾" : "▸"} Full text
      </button>
      {showFull && props.fullText}
    </div>
  );
}

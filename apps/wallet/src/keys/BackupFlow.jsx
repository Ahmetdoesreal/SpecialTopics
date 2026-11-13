import { Button, Card, Notice, TextField } from "@campus-tickets/ui";
import { useState } from "react";
import { challengePassed, checkChallenge, pickChallenge } from "./backup.js";

/**
 * Recovery phrase backup (WALLET-02): warn, show the words, then ask for a few
 * of them at random positions. `reveal()` reads the phrase from storage; it is
 * held only while this screen is open. With `quiz={false}` the words are shown
 * again without a check (a wallet that is already backed up).
 */
export function BackupFlow({ reveal, onConfirmed, onClose, quiz = true, random }) {
  const [step, setStep] = useState("intro");
  const [words, setWords] = useState(null);
  const [written, setWritten] = useState(false);
  const [positions, setPositions] = useState([]);
  const [answers, setAnswers] = useState({});
  const [checked, setChecked] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function show() {
    setError(null);
    try {
      const phrase = await reveal();
      setWords(phrase.split(" "));
      setStep("words");
    } catch {
      setError("Kelimeler okunamadı. Sayfayı yenileyip tekrar deneyin.");
    }
  }

  function startQuiz() {
    setPositions(pickChallenge(words.length, { random }));
    setAnswers({});
    setChecked(null);
    setStep("quiz");
  }

  async function submitQuiz(event) {
    event.preventDefault();
    if (busy) return;
    const result = checkChallenge(words.join(" "), positions, answers);
    setChecked(result);
    if (!challengePassed(result)) return;
    setBusy(true);
    try {
      await onConfirmed();
      setWords(null);
      setStep("done");
    } catch {
      setError("Yedek kaydedilemedi. Tekrar deneyin.");
    } finally {
      setBusy(false);
    }
  }

  if (step === "done") {
    return (
      <Card title="Yedek tamam">
        <Notice tone="success" title="Kurtarma kelimeleriniz doğrulandı.">
          Kâğıdı güvenli bir yerde saklayın. Telefon kaybolursa bu kelimelerle biletlerinize yeniden
          ulaşırsınız.
        </Notice>
        <Button fullWidth onClick={onClose}>
          Tamam
        </Button>
      </Card>
    );
  }

  if (step === "quiz") {
    const wrong = checked ? positions.filter((index) => !checked[index]) : [];
    return (
      <Card title="Kelimeleri doğrula">
        <form onSubmit={submitQuiz} noValidate aria-label="Kelimeleri doğrula">
          <p className="wallet__hint">Kâğıda yazdığınız listeden şu kelimeleri girin.</p>
          {wrong.length > 0 && (
            <Notice tone="danger" title={`${wrong.length} kelime yanlış.`}>
              Kâğıttaki sırayı kontrol edin ya da kelimeleri yeniden gösterip düzeltin.
            </Notice>
          )}
          {error && <Notice tone="danger" title={error} />}
          {positions.map((index) => (
            <TextField
              key={index}
              id={`backup-word-${index}`}
              label={`${index + 1}. kelime`}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={answers[index] ?? ""}
              error={checked && !checked[index] ? "Bu kelime yanlış." : undefined}
              onChange={(change) => {
                const value = change.target.value;
                setAnswers((current) => ({ ...current, [index]: value }));
              }}
            />
          ))}
          <div className="wallet__actions">
            <Button type="submit" size="lg" fullWidth disabled={busy}>
              {busy ? "Kaydediliyor…" : "Doğrula"}
            </Button>
            <Button variant="secondary" fullWidth onClick={() => setStep("words")}>
              Kelimeleri yeniden göster
            </Button>
          </div>
        </form>
      </Card>
    );
  }

  if (step === "words") {
    return (
      <Card title="Kurtarma kelimeleriniz">
        <p className="wallet__hint">Kelimeleri bu sırayla kâğıda yazın. Ekran görüntüsü almayın.</p>
        <ol className="wallet__words" aria-label="Kurtarma kelimeleri">
          {words.map((word, index) => (
            <li key={index} className="wallet__word">
              {word}
            </li>
          ))}
        </ol>
        {quiz ? (
          <>
            <label className="wallet__check">
              <input type="checkbox" checked={written} onChange={(change) => setWritten(change.target.checked)} />
              Kelimeleri sırasıyla kâğıda yazdım.
            </label>
            <div className="wallet__actions">
              <Button size="lg" fullWidth disabled={!written} onClick={startQuiz}>
                Devam
              </Button>
              <Button variant="secondary" fullWidth onClick={onClose}>
                Sonra yap
              </Button>
            </div>
          </>
        ) : (
          <Button fullWidth onClick={onClose}>
            Kapat
          </Button>
        )}
      </Card>
    );
  }

  return (
    <Card title="Kurtarma kelimelerini yedekle">
      <Notice tone="warning" title="Bu kelimeler biletlerinizin anahtarıdır.">
        Kelimeleri gören biri biletlerinizi kendi cüzdanına alabilir. Kimseyle paylaşmayın, fotoğrafını
        çekmeyin, internete yazmayın. Görevliler bu kelimeleri asla istemez.
      </Notice>
      {error && <Notice tone="danger" title={error} />}
      <div className="wallet__actions">
        <Button size="lg" fullWidth onClick={show}>
          Kelimeleri göster
        </Button>
        <Button variant="secondary" fullWidth onClick={onClose}>
          Vazgeç
        </Button>
      </div>
    </Card>
  );
}

import { Button, Notice } from "@campus-tickets/ui";
import { useCallback, useEffect, useState } from "react";
import { ApiError, NetworkError } from "../api/walletApi.js";
import { SouvenirError, blocksToText } from "./souvenirTx.js";

const REFUSED = {
  lock_not_open: "Kulüp kilidi henüz açılmadı.",
  already_released: "Bu hatıra zaten cüzdanınızda.",
  output_spent: "Bilet çıktısı zincirde başka bir işlemle harcanmış.",
};

const SIGN_TEXT = {
  not_my_ticket: "Bilet bu cüzdanın anahtarında değil.",
  wrong_script: "Sunucunun verdiği bilet betiği bu bilete uymuyor; imzalanmadı.",
  wrong_value: "Bilet çıktısının değeri beklenen değil; imzalanmadı.",
  lock_not_open: "Kulüp kilidi henüz açılmadı.",
  fee_too_high: "İşlem ücreti bilet değerini aşıyor.",
};

export function souvenirErrorText(error) {
  if (error instanceof SouvenirError) return SIGN_TEXT[error.code] ?? "İşlem imzalanamadı.";
  if (error instanceof NetworkError) return "Sunucuya ulaşılamadı. Bağlantınızı kontrol edip tekrar deneyin.";
  if (error instanceof ApiError) {
    const code = error.problem?.code;
    if (REFUSED[code]) return REFUSED[code];
    if (error.status === 422) return "Sunucu işlemi kabul etmedi; bilet sahibi bu cüzdan olmayabilir.";
    if (error.status === 502) return "Zincire gönderilemedi. Biraz sonra tekrar deneyin.";
  }
  return "Beklenmeyen bir hata oldu.";
}

const shortTx = (txid) => `${txid.slice(0, 10)}…`;

/**
 * WALLET-14: after the event's CLTV lock, the holder takes the ticket out of the
 * club's co-signed script into a plain output of their own key. Shown on past tickets.
 */
export function SouvenirControl({ api, ticketId, signSouvenir }) {
  const [state, setState] = useState({ status: "loading", souvenir: null, error: null });
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState(null);

  const load = useCallback(async () => {
    try {
      const souvenir = await api.getSouvenir(ticketId);
      setState({ status: "ready", souvenir, error: null });
    } catch (error) {
      // 409: void, unassigned or no lock: there is nothing for the holder to take.
      setState({ status: error instanceof ApiError && error.status === 409 ? "none" : "error", souvenir: null, error });
    }
  }, [api, ticketId]);

  useEffect(() => {
    load();
  }, [load]);

  async function release() {
    setSending(true);
    setNotice(null);
    try {
      const signed = await signSouvenir(state.souvenir);
      const ticket = await api.releaseSouvenir(ticketId, signed.hex);
      setState((s) => ({ ...s, souvenir: { ...s.souvenir, released_txid: ticket.released_txid } }));
      setNotice({
        tone: "success",
        title: "Hatıra cüzdanınızda.",
        message: `${signed.valueSat} sat artık yalnızca sizin anahtarınızda (ücret ${signed.feeSat} sat).`,
      });
    } catch (error) {
      setNotice({ tone: "danger", title: "Hatıra alınamadı.", message: souvenirErrorText(error) });
    } finally {
      setSending(false);
      setConfirming(false);
    }
  }

  if (state.status === "none") return null;
  if (state.status === "loading") {
    return (
      <p className="wallet__hint" role="status">
        Hatıra durumu yükleniyor…
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <p className="wallet__hint">
        Hatıra durumu alınamadı.{" "}
        <Button variant="secondary" onClick={load}>
          Tekrar dene
        </Button>
      </p>
    );
  }

  const { souvenir } = state;
  return (
    <div className="wallet__souvenir" data-souvenir={souvenir.released_txid ? "released" : souvenir.open ? "open" : "locked"}>
      {notice && (
        <Notice tone={notice.tone} title={notice.title}>
          {notice.message}
        </Notice>
      )}
      {souvenir.released_txid ? (
        <p className="wallet__hint">
          Hatıra bilet yalnızca sizin anahtarınızda. İşlem <code title={souvenir.released_txid}>{shortTx(souvenir.released_txid)}</code>
        </p>
      ) : !souvenir.open ? (
        <p className="wallet__hint">
          Kulüp kilidi {souvenir.blocks_left} blok sonra ({blocksToText(souvenir.blocks_left)}) açılacak; sonra
          bileti kulüpten bağımsız olarak cüzdanınıza alabilirsiniz.
        </p>
      ) : confirming ? (
        <div className="wallet__actions" role="group" aria-label="Hatırayı almayı onayla">
          <p className="wallet__hint">
            Bilet çıktısı kulübün ortak imzalı betiğinden sizin anahtarınıza taşınacak. Ücret bilet değerinden (1000
            sat) düşülür. Bundan sonra bilet devredilemez ve kapıda kullanılamaz.
          </p>
          {signSouvenir ? (
            <Button disabled={sending} onClick={release}>
              {sending ? "Gönderiliyor…" : "İmzala ve gönder"}
            </Button>
          ) : null}
          <Button variant="secondary" disabled={sending} onClick={() => setConfirming(false)}>
            Vazgeç
          </Button>
        </div>
      ) : (
        <>
          <p className="wallet__hint">Kulüp kilidi açıldı: bu bileti artık tek başınıza kontrol edebilirsiniz.</p>
          {signSouvenir && (
            <Button variant="secondary" fullWidth onClick={() => setConfirming(true)}>
              Hatırayı cüzdanıma al…
            </Button>
          )}
        </>
      )}
    </div>
  );
}

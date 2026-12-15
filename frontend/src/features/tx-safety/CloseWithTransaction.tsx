import { Modal } from "../../components/Modal";
import { t } from "../../i18n";

/** Closing a Query Tool tab whose transaction is open: closing rolls it back (issue #20). */
export function CloseWithTransaction(props: { title: string; onClose: () => void; onConfirm: () => void }) {
  return (
    <Modal title={t("Close a tab with an open transaction?")} onClose={props.onClose}
      footer={<>
        <button className="btn" autoFocus onClick={props.onClose}>{t("Keep the tab open")}</button>
        <button className="btn danger solid" onClick={props.onConfirm}>{t("Roll back and close")}</button>
      </>}>
      <p>{t("{title} has a transaction that is not committed. Closing the tab rolls it back and its changes are lost.", { title: props.title })}</p>
      <p className="muted">{t("To keep the changes, press Commit first.")}</p>
    </Modal>
  );
}

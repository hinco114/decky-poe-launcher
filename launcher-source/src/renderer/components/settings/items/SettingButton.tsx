import React from "react";

import { SettingButton } from "../../../settings/types";

interface Props {
  item: SettingButton;
  title?: string;
  onClick: (actionId: string) => void;
}

export const ButtonItem: React.FC<Props> = ({ item, title, onClick }) => {
  return (
    <div className="setting-control">
      <button
        className={`setting-btn ${item.variant || "default"}`}
        title={title}
        onClick={() => onClick(item.actionId || "")}
        disabled={item.disabled}
      >
        {item.buttonText}
      </button>
    </div>
  );
};

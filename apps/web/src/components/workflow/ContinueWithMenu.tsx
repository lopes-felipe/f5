import {
  continuationDestinations,
  type ContinuationDestination,
} from "../../lib/workflowContinuation";
import { WORKFLOW_TYPE_DIALOG_LABEL, WORKFLOW_TYPE_ICON } from "../../lib/workflowType";
import { Button } from "../ui/button";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../ui/menu";

export function ContinueWithMenu({
  onSelect,
  submenu = false,
}: {
  onSelect: (destination: ContinuationDestination) => void;
  submenu?: boolean;
}) {
  const items = continuationDestinations.map((type) => {
    const Icon = WORKFLOW_TYPE_ICON[type];
    return (
      <MenuItem key={type} onClick={() => onSelect(type)}>
        <Icon />
        {WORKFLOW_TYPE_DIALOG_LABEL[type]}
      </MenuItem>
    );
  });
  return submenu ? (
    <MenuSub>
      <MenuSubTrigger>Continue with…</MenuSubTrigger>
      <MenuSubPopup>{items}</MenuSubPopup>
    </MenuSub>
  ) : (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="outline" />}>Continue with…</MenuTrigger>
      <MenuPopup align="end">{items}</MenuPopup>
    </Menu>
  );
}

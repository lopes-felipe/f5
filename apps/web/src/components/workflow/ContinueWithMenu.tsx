import { SquarePenIcon } from "lucide-react";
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
  MenuGroup,
  MenuGroupLabel,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../ui/menu";

type ContinueWithMenuProps = {
  onSelect: (destination: ContinuationDestination) => void;
};

export function ContinueWithMenuItems({ onSelect }: ContinueWithMenuProps) {
  return (
    <>
      <MenuItem onClick={() => onSelect("thread")}>
        <SquarePenIcon /> New thread
      </MenuItem>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>Workflows</MenuGroupLabel>
        {continuationDestinations.map((type) => {
          const Icon = WORKFLOW_TYPE_ICON[type];
          return (
            <MenuItem key={type} onClick={() => onSelect(type)}>
              <Icon />
              {WORKFLOW_TYPE_DIALOG_LABEL[type]}
            </MenuItem>
          );
        })}
      </MenuGroup>
    </>
  );
}

export function ContinueWithMenu({
  onSelect,
  submenu = false,
}: ContinueWithMenuProps & { submenu?: boolean }) {
  const items = <ContinueWithMenuItems onSelect={onSelect} />;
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

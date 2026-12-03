import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "../test/i18n";
import { CollectionFieldEditor } from "./collection-cell";
import { CollectionDateCell } from "./collection-date-cell";

afterEach(cleanup);
it("edits one date cell and keeps the draft open if saving fails", async () => {
 const onOpenChange=vi.fn();
 const onSave=vi.fn().mockRejectedValueOnce(new Error("Save failed")).mockResolvedValueOnce({});
 renderWithI18n(<CollectionDateCell value="2027-11-29" label="Renewal: Account" open onOpenChange={onOpenChange} onSave={onSave} />);
 await screen.findByRole("grid", { name: "November 2027" }, { timeout: 5000 });
 fireEvent.click(screen.getByRole("switch",{name:"Date reminders"}));
 fireEvent.change(screen.getByLabelText("Days before (0 = same day)"),{target:{value:"2"}});
 fireEvent.change(screen.getByLabelText("Time zone (IANA)"),{target:{value:"UTC"}});
 fireEvent.click(screen.getByRole("button",{name:"Save"}));
 await waitFor(()=>expect(screen.getByRole("alert")).toHaveTextContent("Save failed"));
 expect(onOpenChange).not.toHaveBeenCalledWith(false);
 expect(screen.getByLabelText("Date")).toHaveValue("2027-11-29");
 fireEvent.click(screen.getByRole("button",{name:"Save"}));
 await waitFor(()=>expect(onOpenChange).toHaveBeenCalledWith(false));
 expect(onSave).toHaveBeenLastCalledWith("2027-11-29",{days_before:2,time:"09:00",timezone:"UTC"});
}, 10000);
it("disables only this cell's reminder when its date is cleared", async () => {
 const onSave=vi.fn().mockResolvedValue({});
 renderWithI18n(<CollectionDateCell value="2027-11-29" reminder={{days_before:0,time:"09:00",timezone:"UTC"}} label="Due: Row" open onOpenChange={vi.fn()} onSave={onSave} />);
 fireEvent.change(screen.getByLabelText("Date"),{target:{value:""}});
 expect(screen.getByRole("switch",{name:"Date reminders"})).not.toBeChecked();
 fireEvent.click(screen.getByRole("button",{name:"Save"}));
 await waitFor(()=>expect(onSave).toHaveBeenCalledWith(null,null));
});

it("starts a fresh date draft when record navigation changes the cell", () => {
 const onSave=vi.fn().mockResolvedValue({});
 const view=renderWithI18n(<CollectionFieldEditor record={{ id:"a",workspace_id:"w",collection_id:"c",title:"A",revision:1,created_at:"",links:{},fields:{due:"2027-11-29"},reminders:{due:{days_before:2,time:"09:00",timezone:"UTC"}} }} field={{id:"due",name:"Due",type:"date",position:0,config:{options:[]}}} open onOpenChange={vi.fn()} onChange={vi.fn()} onSaveDate={onSave} />);
 view.rerender(<CollectionFieldEditor record={{ id:"b",workspace_id:"w",collection_id:"c",title:"B",revision:1,created_at:"",links:{},fields:{due:"2028-12-20"} }} field={{id:"due",name:"Due",type:"date",position:0,config:{options:[]}}} open onOpenChange={vi.fn()} onChange={vi.fn()} onSaveDate={onSave} />);
 expect(screen.getByLabelText("Date")).toHaveValue("2028-12-20");
 expect(screen.getByRole("switch",{name:"Date reminders"})).not.toBeChecked();
});

"use client";

import { useTranslations } from "next-intl";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

interface LeaveGameDialogProps {
    open: boolean;
    onCancel(): void;
    description: string;
    onConfirm(): void;
    disabled?: boolean;
}

export function LeaveGameDialog({ open, onCancel, description, onConfirm, disabled = false }: LeaveGameDialogProps) {
    const t = useTranslations();
    return (
        <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onCancel()}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{t("confirmations.exitGame.title")}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <Button type="button" variant="ghost" onClick={onCancel} disabled={disabled}>
                        {t("common.cancel")}
                    </Button>
                    <Button type="button" onClick={onConfirm} disabled={disabled}>
                        {t("confirmations.exitGame.confirm")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

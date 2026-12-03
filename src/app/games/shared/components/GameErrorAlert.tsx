import { AlertCircle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

export default function GameErrorAlert({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
    return (
        <Alert variant="destructive" role="alert" className={className}>
            <AlertCircle className="size-4" />
            <AlertTitle>{title}</AlertTitle>
            <AlertDescription>{children}</AlertDescription>
        </Alert>
    );
}

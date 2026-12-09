import type { Messages as EnMessages } from "@/messages/en";
import type { Locale } from "./locales";

declare module "next-intl" {
    interface AppConfig {
        Locale: Locale;
        Messages: EnMessages;
    }
}

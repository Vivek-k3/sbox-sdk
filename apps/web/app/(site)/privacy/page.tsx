import { LegalPage, legalMetadata } from "../_legal/legal-page";

export const metadata = legalMetadata("privacy");

const PrivacyPage = () => <LegalPage slug="privacy" />;

export default PrivacyPage;

import { LegalPage, legalMetadata } from "../_legal/legal-page";

export const metadata = legalMetadata("terms");

const TermsPage = () => <LegalPage slug="terms" />;

export default TermsPage;

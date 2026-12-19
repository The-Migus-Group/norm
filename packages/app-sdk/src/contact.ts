import type { ApiClient } from "./api-client.js";

export type ContactSubject = string;

export interface ContactSubjectOption {
  subject: ContactSubject;
  displayName: string;
  description?: string;
}

export interface ContactSubmission {
  subject: ContactSubject;
  name: string;
  email: string;
  organization?: string;
  phone?: string;
  message: string;
  turnstileToken: string;
}

export interface ContactAcceptance {
  id: string;
  status: "accepted";
}

export interface ContactRoute {
  subject: ContactSubject;
  displayName: string;
  description?: string;
  mode: "tenant_contacts" | "custom";
  recipients: string[];
  updatedAt: string | null;
}

export interface ContactRouteUpdate {
  mode: "tenant_contacts" | "custom";
  recipients?: string[];
}

export interface ContactRouteDefinition {
  subject: ContactSubject;
  displayName: string;
  description?: string;
  mode: "tenant_contacts" | "custom";
  recipients?: string[];
}

export class ContactClient {
  constructor(private readonly api: ApiClient) {}

  subjects(): Promise<{ subjects: ContactSubjectOption[] }> {
    return this.api.get("/v1/contact/subjects", { auth: "none" });
  }

  submit(contact: ContactSubmission): Promise<ContactAcceptance> {
    return this.api.post("/v1/contact", contact, { auth: "none" });
  }

  adminRoutes(): Promise<{ routes: ContactRoute[] }> {
    return this.api.get("/v1/admin/contact-routing");
  }

  adminUpdateRoute(
    subject: ContactSubject,
    update: ContactRouteUpdate,
  ): Promise<ContactRoute> {
    return this.api.patch(
      `/v1/admin/contact-routing/${encodeURIComponent(subject)}`,
      update,
    );
  }

  adminReplaceRoutes(
    routes: ContactRouteDefinition[],
  ): Promise<{ routes: ContactRoute[] }> {
    return this.api.put("/v1/admin/contact-routing", { routes });
  }

  adminResetRoutes(): Promise<{ routes: ContactRoute[] }> {
    return this.api.delete("/v1/admin/contact-routing");
  }
}

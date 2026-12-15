export type CompanyIdString = string & { readonly __brand: "CompanyIdString" };
export type ApprovalReference = string & { readonly __brand: "ApprovalReference" };

export type ApprovalHeader = {
  operationId: CompanyIdString;
  revision: CompanyIdString;
  approver: "user";
  approvedAt: number;
  inputType: "tap";
  reference: ApprovalReference;
};

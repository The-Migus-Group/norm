-- Directory listing is opt-in consent: a member appears in the member
-- directory only after explicitly agreeing to be listed. The default is 0 so
-- existing profiles, and members created without an application, are unlisted
-- until the member opts in through the account profile.
ALTER TABLE member_profile ADD COLUMN directoryListing INTEGER NOT NULL DEFAULT 0
  CHECK (directoryListing IN (0, 1));

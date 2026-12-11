CREATE TABLE commission_period_balances (
  business_id integer NOT NULL,
  start_on date NOT NULL,
  user_id integer NOT NULL REFERENCES users(id),
  opening numeric(16,2) NOT NULL,
  closing numeric(16,2) NOT NULL,
  business_name varchar(100) NOT NULL,
  salesperson varchar(120) NOT NULL,
  currency varchar(3) NOT NULL,
  PRIMARY KEY (business_id, start_on, user_id),
  FOREIGN KEY (business_id, start_on) REFERENCES commission_periods(business_id, start_on)
);

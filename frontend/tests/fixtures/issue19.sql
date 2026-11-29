set term ^;
execute block (
    XSEARCHTERM     varchar( 200) = :SEARCH_TERM,
    XREPLACEMENT    varchar( 200) = :REPLACEMENT,
    XCASESENSITIVE  boolean = :CASE_SENSITIVE,
    XWHOLEWORDSONLY boolean = :WHOLE_WORDS_ONLY,
    XPREVIEWONLY    boolean = :PREVIEW_ONLY)
returns (
    TABLE_NAME varchar( 63) character set UTF8,
    FIELD_NAME varchar( 63) character set UTF8,
    OLD_VALUE  blob sub_type TEXT,
    NEW_VALUE  blob sub_type TEXT,
    STATUS     varchar( 100))
as
    declare variable LSEARCHCOMPARE  varchar( 200);
    declare variable LREPLACEMENT    varchar( 200);
    declare variable LLENGTH         integer;
    declare variable LTABLESQL       varchar( 200);
    declare variable LFIELDSQL       varchar( 200);
    declare variable LDBKEY          char( 8) character set OCTETS;
    declare variable LHITS           integer;
    declare variable LCASESENSITIVE  boolean;
    declare variable LWHOLEWORDSONLY boolean;
    declare variable LFAST           boolean;

/* Fast path: process as VARCHAR in memory */
    declare procedure REPLACETEXT (
        XTEXT           varchar( 8191),
        XSEARCHTERM     varchar( 200),
        XREPLACEMENT    varchar( 200),
        XLENGTH         integer,
        XCASESENSITIVE  boolean,
        XWHOLEWORDSONLY boolean)
    returns (
        XNEW  varchar( 8191),
        XHITS integer)
    as
        declare variable LCOMPARE     varchar( 8191);
        declare variable LSTART       integer;
        declare variable LSEARCHSTART integer;
        declare variable LPOS         integer;
        declare variable LWHOLEWORD   boolean;
        declare variable LCHAR        varchar( 1);
    begin
      if ( XCASESENSITIVE) then
      begin
        LCOMPARE = XTEXT;
      end
      else
      begin
        LCOMPARE = upper( XTEXT);
      end

      XNEW = '';
      XHITS = 0;
      LSTART = 1;
      LSEARCHSTART = 1;
      LPOS = position( XSEARCHTERM, LCOMPARE, LSEARCHSTART);

      while ( LPOS > 0) do
      begin
        LWHOLEWORD = true;

        if ( XWHOLEWORDSONLY) then
        begin
          if ( LPOS > 1) then
          begin
            LCHAR = substring( XTEXT from LPOS - 1 for 1);
            if ( upper( LCHAR) <> lower( LCHAR) or
                LCHAR between '0' and '9' or
                LCHAR in ( '_', 'ß')) then
            begin
              LWHOLEWORD = false;
            end
          end

          LCHAR = substring( XTEXT from LPOS + XLENGTH for 1);
          if ( upper( LCHAR) <> lower( LCHAR) or
              LCHAR between '0' and '9' or
              LCHAR in ( '_', 'ß')) then
          begin
            LWHOLEWORD = false;
          end
        end

        if ( LWHOLEWORD) then
        begin
          XNEW = XNEW || substring( XTEXT from LSTART for LPOS - LSTART) || XREPLACEMENT;
          LSTART = LPOS + XLENGTH;
          LSEARCHSTART = LSTART;
          XHITS = XHITS + 1;
        end
        else
        begin
          LSEARCHSTART = LPOS + 1;
        end

        LPOS = position( XSEARCHTERM, LCOMPARE, LSEARCHSTART);
      end

      XNEW = XNEW || substring( XTEXT from LSTART);
    end

/* Slow path: only for very long texts as BLOB */
    declare procedure REPLACEBLOB (
        XTEXT           blob sub_type TEXT,
        XSEARCHTERM     varchar( 200),
        XREPLACEMENT    varchar( 200),
        XLENGTH         integer,
        XCASESENSITIVE  boolean,
        XWHOLEWORDSONLY boolean)
    returns (
        XNEW  blob sub_type TEXT,
        XHITS integer)
    as
        declare variable LCOMPARE     blob sub_type TEXT;
        declare variable LSTART       integer;
        declare variable LSEARCHSTART integer;
        declare variable LPOS         integer;
        declare variable LWHOLEWORD   boolean;
        declare variable LCHAR        varchar( 1);
    begin
      if ( XCASESENSITIVE) then
      begin
        LCOMPARE = XTEXT;
      end
      else
      begin
        LCOMPARE = upper( XTEXT);
      end

      XNEW = '';
      XHITS = 0;
      LSTART = 1;
      LSEARCHSTART = 1;
      LPOS = position( XSEARCHTERM, LCOMPARE, LSEARCHSTART);

      while ( LPOS > 0) do
      begin
        LWHOLEWORD = true;

        if ( XWHOLEWORDSONLY) then
        begin
          if ( LPOS > 1) then
          begin
            LCHAR = substring( XTEXT from LPOS - 1 for 1);
            if ( upper( LCHAR) <> lower( LCHAR) or
                LCHAR between '0' and '9' or
                LCHAR in ( '_', 'ß')) then
            begin
              LWHOLEWORD = false;
            end
          end

          LCHAR = substring( XTEXT from LPOS + XLENGTH for 1);
          if ( upper( LCHAR) <> lower( LCHAR) or
              LCHAR between '0' and '9' or
              LCHAR in ( '_', 'ß')) then
          begin
            LWHOLEWORD = false;
          end
        end

        if ( LWHOLEWORD) then
        begin
          XNEW = XNEW || substring( XTEXT from LSTART for LPOS - LSTART) || XREPLACEMENT;
          LSTART = LPOS + XLENGTH;
          LSEARCHSTART = LSTART;
          XHITS = XHITS + 1;
        end
        else
        begin
          LSEARCHSTART = LPOS + 1;
        end

        LPOS = position( XSEARCHTERM, LCOMPARE, LSEARCHSTART);
      end

      XNEW = XNEW || substring( XTEXT from LSTART);
    end
begin
  LCASESENSITIVE = coalesce( XCASESENSITIVE, false);
  LWHOLEWORDSONLY = coalesce( XWHOLEWORDSONLY, false);
  LREPLACEMENT = coalesce( XREPLACEMENT, '');
  LLENGTH = coalesce( char_length( XSEARCHTERM), 0);

  if ( LCASESENSITIVE) then
  begin
    LSEARCHCOMPARE = XSEARCHTERM;
  end
  else
  begin
    LSEARCHCOMPARE = upper( XSEARCHTERM);
  end

  if ( LLENGTH > 0) then
  begin
    for select trim( RF.RDB$RELATION_NAME),
               trim( RF.RDB$FIELD_NAME)
        from RDB$RELATION_FIELDS RF
        join RDB$RELATIONS R on R.RDB$RELATION_NAME = RF.RDB$RELATION_NAME
        join RDB$FIELDS F on F.RDB$FIELD_NAME = RF.RDB$FIELD_SOURCE
        where coalesce( R.RDB$SYSTEM_FLAG, 0) = 0 and
              coalesce( R.RDB$RELATION_TYPE, 0) = 0 and
              F.RDB$COMPUTED_BLR is null and
              coalesce( F.RDB$CHARACTER_SET_ID, 0) <> 1 and
              ( F.RDB$FIELD_TYPE in ( 14, 37) or
              ( F.RDB$FIELD_TYPE = 261 and
              F.RDB$FIELD_SUB_TYPE = 1)) and
              ( F.RDB$FIELD_TYPE = 261 or
              F.RDB$CHARACTER_LENGTH >= :LLENGTH)
        order by RF.RDB$RELATION_NAME, RF.RDB$FIELD_POSITION
        into :TABLE_NAME,
             :FIELD_NAME
    do
    begin
      LTABLESQL = '"' || replace( TABLE_NAME, '"', '""') || '"';
      LFIELDSQL = '"' || replace( FIELD_NAME, '"', '""') || '"';

      /* CONTAINING as a fast pre-filter (always case-insensitive) */
      for execute statement( 'SELECT RDB$DB_KEY, ' || LFIELDSQL || ' FROM ' || LTABLESQL || ' WHERE ' || LFIELDSQL || ' CONTAINING CAST( ? AS VARCHAR(200))')( XSEARCHTERM)
              into :LDBKEY, :OLD_VALUE
      do
      begin
        LFAST = false;
        LHITS = 0;

        if ( char_length( OLD_VALUE) <= 8000) then
        begin
          begin
            execute procedure REPLACETEXT( OLD_VALUE,
                                           LSEARCHCOMPARE,
                                           LREPLACEMENT,
                                           LLENGTH,
                                           LCASESENSITIVE,
                                           LWHOLEWORDSONLY)
                returning_values :NEW_VALUE, :LHITS;
            LFAST = true;
            when any do
            begin
              /* e.g. result longer than VARCHAR -> BLOB path */
              LFAST = false;
            end
          end
        end

        if ( not LFAST) then
        begin
          execute procedure REPLACEBLOB( OLD_VALUE,
                                         LSEARCHCOMPARE,
                                         LREPLACEMENT,
                                         LLENGTH,
                                         LCASESENSITIVE,
                                         LWHOLEWORDSONLY)
              returning_values :NEW_VALUE, :LHITS;
        end

        if ( LHITS > 0) then
        begin
          if ( coalesce( XPREVIEWONLY, true)) then
          begin
            STATUS = LHITS || ' hit(s) - preview only';
          end
          else
          begin
            begin
              execute statement( 'UPDATE ' || LTABLESQL || ' SET ' || LFIELDSQL || ' = ?' || ' WHERE RDB$DB_KEY = ?')( NEW_VALUE,
                                                                                                                     LDBKEY);
              STATUS = LHITS || ' hit(s) - replaced';
              when any do
              begin
                STATUS = 'ERROR (GDSCODE ' || gdscode || ')';
              end
            end
          end

          suspend;
        end
      end
    end
  end
end^
set term ;^
